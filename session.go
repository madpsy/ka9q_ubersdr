package main

import (
	"context"
	"fmt"
	"log"
	"math"
	"math/rand"
	"net"
	"regexp"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

// maxRadiodChannels is the hard upper limit on total radiod channels (all types combined).
// radiod itself supports up to 2000 channels; we enforce this here to reject new user
// sessions before radiod silently drops them.
const maxRadiodChannels = 2000

// fmSquelchEnabled controls whether set_squelch commands are forwarded to radiod
// for FM/NFM sessions.  Set to true to re-enable once the FM squelch feature is
// fully implemented and tested.  When false, UpdateSquelch is a no-op for fm/nfm.
const fmSquelchEnabled = false

// radiodController is the interface that SessionManager uses to talk to radiod.
// *RadiodController satisfies this interface; tests can inject a stub.
type radiodController interface {
	CreateChannelWithBandwidth(name string, frequency uint64, mode string, sampleRate int, ssrc uint32, bandwidth int) error
	CreateSpectrumChannel(name string, frequency uint64, binCount int, binBandwidth float64, ssrc uint32, crossover float64) error
	TerminateChannel(name string, ssrc uint32) error
	UpdateSpectrumChannel(ssrc uint32, frequency uint64, binBandwidth float64, binCount int, sendBinCount bool, crossover float64) error
	UpdateChannel(ssrc uint32, frequency uint64, mode string, bandwidthLow, bandwidthHigh int, sendBandwidth bool) error
	UpdateChannelWithAGC(ssrc uint32, frequency uint64, mode string, bandwidthLow, bandwidthHigh int, sendBandwidth bool, agc *AGCParams) error
	UpdateSquelch(ssrc uint32, squelchOpen, squelchClose float32) error
	SetAGC(ssrc uint32, params AGCParams) error
	GetFrontendStatus(ssrc uint32) *FrontendStatus
	RefreshAudioLifetime(ssrc uint32) error
	GetAllChannelStatus() map[uint32]*ChannelStatus
	GetChannelStatus(ssrc uint32) *ChannelStatus
}

// ssrcAllocAttempts bounds the retry loop in allocateSSRC.
const ssrcAllocAttempts = 100

// allocateSSRC returns an unused SSRC in the range [10000, 99999].
//
// The range is deliberately narrow. radiod names each demodulator thread
// "<demod> <ssrc>" (ka9q-radio src/modes.c, "linear 41287"), Linux caps thread
// names at 15 characters, and pthread_setname_np() fails with ERANGE rather
// than truncating -- radiod ignores that error, so an over-long name leaves the
// thread called "radiod".  readThreadStats/matchThreadToSSRC in
// radiod_channels_api.go locate a channel's CPU usage by finding the decimal
// SSRC as a token in the thread name, so an over-long name silently breaks
// per-channel CPU attribution.  Five digits keeps even "spectrum2 99999"
// (15 chars exactly) within budget, for every demod name and after any mode
// change on a live channel.
//
// inUse reports whether an SSRC is already taken.  Callers hold whatever lock
// guards the maps it consults; allocateSSRC does no locking of its own.
//
// 90000 values against the tens of channels ubersdr runs makes a collision
// vanishingly unlikely, but the loop is bounded so a full range cannot hang.
func allocateSSRC(inUse func(uint32) bool) (uint32, error) {
	for i := 0; i < ssrcAllocAttempts; i++ {
		ssrc := uint32(10000 + rand.Int31n(90000))
		if !inUse(ssrc) {
			return ssrc, nil
		}
	}
	return 0, fmt.Errorf("failed to allocate unique SSRC after %d attempts", ssrcAllocAttempts)
}

// BytesSample represents a sample of bytes sent at a specific time
type BytesSample struct {
	Timestamp time.Time
	Bytes     uint64
}

// SharedDefaultChannel holds the single on-demand radiod spectrum channel that is shared
// among all users whose spectrum parameters match the configured defaults.
// Lifecycle: created on first subscriber, torn down when the last subscriber leaves.
// All fields except mu are protected by SessionManager.mu (held as write lock during
// create/destroy transitions). mu is only used in distributeSpectrum() which runs
// outside sm.mu to take a snapshot of subscribers for fan-out.
type SharedDefaultChannel struct {
	active      bool                // true while the radiod channel exists
	ssrc        uint32              // SSRC assigned to the shared radiod channel
	channelName string              // radiod channel name (e.g. "spectrum-shared-XXXXXXXX")
	subscribers map[string]*Session // sessionID → *Session
	mu          sync.RWMutex        // guards subscribers snapshot in distributeSpectrum only
}

// Session represents a user session with an associated radiod channel
type Session struct {
	ID            string
	ChannelName   string
	SSRC          uint32 // Unique SSRC for this session's radiod channel
	Frequency     uint64
	Mode          string
	Bandwidth     int // Bandwidth in Hz (for USB/LSB modes) - DEPRECATED, use BandwidthLow/High
	BandwidthLow  int // Low edge of filter in Hz (can be negative)
	BandwidthHigh int // High edge of filter in Hz
	SampleRate    int
	Channels      int // Number of audio channels (1=mono, 2=stereo for IQ)
	CreatedAt     time.Time
	LastActive    time.Time
	AudioChan     chan AudioPacket

	// captureStamp turns RTP timestamps into capture times; touched only by
	// the audio receive goroutine.  See capture_time.go.
	captureStamp captureStamp
	Done          chan struct{}
	mu            sync.RWMutex

	// Connection info
	SourceIP       string // Direct connection IP (RemoteAddr)
	ClientIP       string // True client IP (from X-Forwarded-For if present)
	UserSessionID  string // Client-generated UUID to link audio and spectrum sessions
	UserAgent      string // User-Agent string from the client
	BypassPassword string // Password used for bypass authentication (if any)
	AuthMethod     string // Authentication method: "password", "ip_bypass", or "" for normal
	Country        string // Country name from GeoIP lookup (internal use only)
	CountryCode    string // ISO country code from GeoIP lookup (internal use only)

	// VFO is which of the listener's simultaneous audio channels this is: 0 for
	// the ordinary one, 1..N-1 for a secondary (IsSecondary).  Fixed at creation;
	// see session_secondary_audio.go for what a secondary may and may not do.
	VFO         int
	IsSecondary bool

	// blockExempt is true when this session must never be served the
	// blocked-range announcement: an internal session (empty ClientIP), or a
	// listener bypassed by IP or by password.  Both inputs are fixed for the
	// life of a session -- a different password means a new connection and so a
	// new session -- so it is decided once here rather than per packet.  See
	// audio_blocked.go.
	blockExempt bool

	// blockActive is whether the last packet routed to this session was the
	// announcement rather than real audio.  Written by routeAudio on the audio
	// receive goroutine, read by the streaming goroutines, hence atomic: it is
	// what tells the audio gate not to squelch the announcement and the DSP
	// insert not to denoise it.
	blockActive atomic.Bool

	// blockCursor is the read position within the announcement, in bytes.
	// Touched only by routeAudio, which is single-goroutine, so it needs no
	// synchronisation of its own.
	blockCursor int

	// WebSocket connection (for closing when kicked)
	WSConn interface{} // *wsConn, stored as interface{} to avoid import cycle

	// Spectrum-specific fields (only used when Mode == "spectrum")
	IsSpectrum         bool
	IsBackground       bool // True for internal/background spectrum sessions (noisefloor, frequency-reference) that should be polled at a slower rate
	IsSharedSubscriber bool // True when this session is subscribed to the shared default spectrum channel
	BinCount           int
	BinBandwidth       float64
	SpectrumChan       chan []float32 // Channel for spectrum data

	// Poll-rate control for private spectrum sessions.
	// PollDivisor is written by the WebSocket set_rate handler and read by the
	// pollLoop goroutine; atomic access avoids a mutex.
	// 0 and 1 both mean full rate (zero value = full rate, no init needed).
	// pollTickCount is only ever incremented by the single pollLoop goroutine
	// so it needs no synchronisation.
	PollDivisor   atomic.Int32 // 1=full rate, 2=half, …, 8=1/8 rate
	pollTickCount int          // incremented each poll tick; poll when tickCount%divisor==0

	// Per-session frequency-gain LUT (lookup table).
	// gainLUT[j] holds the pre-computed dB offset for bin j, derived from the
	// configured GainDBFrequencyRanges.  It is rebuilt lazily in
	// sendSpectrumToSession whenever the session's Frequency or BinBandwidth
	// changes, avoiding the O(bins × ranges) nested loop on every packet.
	gainLUT     []float32 // pre-computed per-bin gain offsets (dB)
	gainLUTFreq uint64    // Frequency used when gainLUT was last built
	gainLUTBW   float64   // BinBandwidth used when gainLUT was last built

	// Network statistics (protected by mu)
	AudioBytesSent     uint64 // Total audio bytes sent
	WaterfallBytesSent uint64 // Total waterfall/spectrum bytes sent

	// Sliding window for instantaneous throughput (1 second window)
	audioSamples     []BytesSample // Samples for audio bytes
	waterfallSamples []BytesSample // Samples for waterfall bytes

	// Cumulative tracking for session activity logging
	VisitedBands map[string]bool // Set of band names visited during this session
	VisitedModes map[string]bool // Set of modes used during this session
	bandsMu      sync.RWMutex    // Protect VisitedBands map
	modesMu      sync.RWMutex    // Protect VisitedModes map

	// Audio extension tap (for streaming audio to background processors)
	audioExtensionChan chan AudioSample
	audioExtensionMu   sync.RWMutex

	// retuneFollower, when set, is told this session's new dial frequency
	// after every retune that moves it. An audio extension with a private
	// channel of its own uses it to keep that channel on the frequency the
	// listener is tuned to; see private_iq_channel.go. retuneFollowerGen
	// identifies the installation, so that clearing never has to compare
	// interface values (which panics for a non-comparable dynamic type).
	// Both protected by mu.
	retuneFollower    retuneFollower
	retuneFollowerGen uint64

	// DSP noise-reduction insert.
	// Non-nil when the client has enabled the DSP insert for this session.
	// Protected by dspInsertMu.  IQ modes never use the insert regardless of
	// this field — streamAudio() checks the mode on every packet.
	dspInsert       *DSPInsert
	dspInsertMu     sync.RWMutex
	dspLastStarted  time.Time         // wall-clock time of the last successful DSP insert start (rate-limit)
	dspFilter       string            // name of the active filter, e.g. "nr4" (empty when disabled)
	dspActiveParams map[string]string // merged init + runtime params for the active filter (nil when disabled)

	// HTTP audio stream tap (for Android Chrome lock-screen / media notification).
	// Non-nil when GET /audio/stream is active for this session.
	// streamAudio() forwards audio packets here instead of the WebSocket binary
	// connection when this is set.  Signal-quality packets continue over WebSocket.
	// Protected by httpAudioMu.  The channel is NEVER closed — only the pointer
	// is set to nil on teardown, avoiding any send-on-closed-channel panic.
	httpAudioChan chan AudioPacket
	httpAudioMu   sync.Mutex

	// Audio gate thresholds (client-side, ubersdr-internal — radiod is not involved).
	// Audio packets are dropped before encoding/sending when the signal is below
	// the threshold.  Signal-quality data (silence ticker packets) continues
	// flowing over the WebSocket regardless of gate state.
	//
	// -999 is the sentinel meaning "disabled" (default for new sessions).
	// Valid range for both fields: -999 to +999.
	//
	// AudioGateMinSNR:   minimum SNR in dB (basebandPower − noiseDensity).
	//                    SNR is always ≥ 0 for a real signal; -999 = disabled.
	// AudioGateMinPower: minimum baseband power in dBFS (a negative value, e.g. -80).
	//                    -999 = disabled.
	//
	// Hysteresis: gate closes 3 dB below the open threshold.
	// Hang timer: gate stays open for 500 ms after the last above-threshold reading.
	//
	// Protected by mu.
	AudioGateMinSNR     float32
	AudioGateMinPower   float32
	AudioGateLastOpenAt time.Time // zero = gate never opened; reset each time a packet passes

	// Retune settling.
	//
	// A mode change makes radiod reload a preset, which rebuilds the channel
	// filter and restarts the demodulator.  For the block or two that takes,
	// three things are true at once and all of them lie: the audio still coming
	// out was demodulated by the previous channel, the cached ChannelStatus
	// still describes the previous channel, and radiod's own AGC and noise
	// estimate have not converged on the new one.  Judging the audio gate on any
	// of that opens it on noise -- the reported symptom being a VFO scan that
	// halts on empty channels whenever the mode changes between them.
	//
	// So a mode change opens a window in which no audio is passed and no signal
	// figure is reported.  retuneAt is when the command went out; the window
	// closes retuneSettleTail after radiod answers it, because radiod answers
	// every command with a status packet (ka9q-radio src/radio.c) and the first
	// one stamped after the command proves the new preset is in force.
	// retuneSettleTimeout is the backstop: a status we never see must not mute
	// the session for ever.
	//
	// Protected by mu.  Zero retuneAt means settled, which is the normal state.
	retuneAt        time.Time
	retuneSettledAt time.Time

	// User-overridden AGC parameters (radiod-side — sent via set_agc).
	// nil means the user has not overridden this field; the radiod preset value is used.
	// These are re-applied after every mode change because the preset reload resets radiod's AGC.
	// Protected by mu.
	UserAGCHangTime     *float32
	UserAGCRecoveryRate *float32
	UserAGCThreshold    *float32

	// Client-requested mute.  When true, streamAudio() suppresses all audio
	// packets (both WebSocket and HTTP paths) but continues sending
	// signal-quality silence packets so the client can still display S-meter
	// and SNR data.  Default: false (unmuted).
	// Protected by mu.
	Muted bool

	// What radiod last said this session's spectrum channel is actually doing,
	// as against Frequency/BinBandwidth/BinCount above, which are what it has
	// been asked to do.  The two are not the same thing and the difference is
	// the whole point of these fields: a command is an unacknowledged datagram
	// and radiod drops any that arrive while its short per-channel queue is
	// busy, so a pan can be lost with nothing anywhere reporting an error.
	//
	// radiodSpectrumAt is when the report arrived, and spectrumSentAt when the
	// last command went out.  A report cannot describe a change radiod had not
	// been told about yet, and for a while afterwards it still will not, so the
	// two are compared with spectrumSettleTime between them before any weight
	// is put on the difference.
	//
	// Protected by mu.  Zero radiodSpectrumAt means nothing has been heard yet.
	radiodFrequency    uint64
	radiodBinBandwidth float64
	radiodBinCount     int
	radiodSpectrumAt   time.Time
	spectrumSentAt     time.Time

	// spectrumCrossover is radiod's CROSSOVER for this channel: which of its two
	// spectrum algorithms runs. It is remembered because the resync watchdog
	// re-sends the bin bandwidth, and a bandwidth restated against a stale
	// crossover would land on the other algorithm.
	//
	// 0 is a meaningful value here -- it means "always wideband" -- so the
	// separate flag, not a zero test, says whether anyone has an opinion.
	spectrumCrossover    float64
	spectrumCrossoverSet bool
}

// spectrumParamTolerance is how close two bin bandwidths must be to count as
// equal.  Bin bandwidth crosses the wire as a float32 and comes back as one, so
// an exact comparison would report a mismatch that no command could ever fix.
const spectrumParamTolerance = 0.01

// spectrumSettleTime is how long after a command goes to radiod a report about
// that channel may still be describing how it was beforehand, and so cannot be
// read as radiod having ignored us.
//
// It has to cover the whole round trip: the pacer may hold the command back
// (spectrumUpdateMinGap), radiod applies it on a block boundary, and the change
// is not visible until the next poll comes back (spectrum.poll_period_ms,
// 100 ms by default).  Judging sooner would answer every ordinary retune with
// one redundant re-send, from the status packet that was already in flight.
const spectrumSettleTime = 250 * time.Millisecond

// noteSpectrumCommand records that a command carrying this session's spectrum
// geometry has just been sent to radiod.  Anything radiod reported before now
// describes the channel as it was beforehand.
func (s *Session) noteSpectrumCommand() {
	s.mu.Lock()
	s.spectrumSentAt = time.Now()
	s.mu.Unlock()
}

// observeRadiodSpectrum records the geometry radiod reported for this session's
// channel, stamped with when the status packet reached us.
func (s *Session) observeRadiodSpectrum(frequency uint64, binBandwidth float64, binCount int, at time.Time) {
	s.mu.Lock()
	s.radiodFrequency = frequency
	s.radiodBinBandwidth = binBandwidth
	s.radiodBinCount = binCount
	s.radiodSpectrumAt = at
	s.mu.Unlock()
}

// spectrumIntent returns the geometry this session has asked radiod for, plus
// the time of the last command that carried it.
func (s *Session) spectrumIntent() (frequency uint64, binBandwidth float64, binCount int, sentAt time.Time) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.Frequency, s.BinBandwidth, s.BinCount, s.spectrumSentAt
}

// crossoverIntent returns the CROSSOVER this session wants radiod to use, which
// for anything that never expressed a preference is radiod's own default -- so
// stating it explicitly changes nothing for them.
func (s *Session) crossoverIntent() float64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if !s.spectrumCrossoverSet {
		return radiodSpectrumCrossoverHz
	}
	return s.spectrumCrossover
}

// radiodContradicts reports whether radiod is known to be running this channel
// with a geometry other than the one given.
//
// "Known" is the load-bearing word.  It answers false when nothing has been
// heard from radiod, when the last thing heard is too close behind the last
// command to be describing its effect (see spectrumSettleTime), and for a
// subscriber to the shared channel, whose geometry is the shared channel's
// business and not any one subscriber's to re-assert.
func (s *Session) radiodContradicts(frequency uint64, binBandwidth float64, binCount int) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.IsSharedSubscriber || s.radiodSpectrumAt.IsZero() ||
		s.radiodSpectrumAt.Sub(s.spectrumSentAt) < spectrumSettleTime {
		return false
	}
	return s.radiodFrequency != frequency ||
		s.radiodBinCount != binCount ||
		math.Abs(s.radiodBinBandwidth-binBandwidth) >= spectrumParamTolerance
}

// SessionManager manages all active sessions
type SessionManager struct {
	sessions             map[string]*Session
	ssrcToSession        map[uint32]*Session        // Map SSRC to session for audio routing
	kickedUUIDs          map[string]time.Time       // Map of kicked user_session_ids with expiry time
	kickedUUIDLastLogged map[string]time.Time       // Rate-limit: last time a log was emitted for this kicked UUID
	userSessionFirst     map[string]time.Time       // Map of user_session_id to first seen time
	userSessionUUIDs     map[string]int             // Map of user_session_id to count of sessions (for limiting unique users)
	ipToUUIDs            map[string]map[string]bool // Map of IP address to set of UUIDs (for limiting unique UUIDs per IP)
	userAgents           map[string]string          // Map of user_session_id to User-Agent string
	userAgentLastSeen    map[string]time.Time       // Map of user_session_id to last time it had an active session
	humanCheck           *HumanCheck                // on or off; see human_check.go
	humanAdmitted        map[string]string          // Map of user_session_id allowed to listen to the pass it came with ("" = none needed)
	uuidToIP             map[string]string          // Map of user_session_id to bound IP address (for security)
	uuidAudioSessions    map[string]string          // Map of user_session_id to PRIMARY audio session ID (enforces 1 primary per UUID; secondaries are never in here)
	uuidSecondaryAudio   map[string]map[int]string  // Map of user_session_id to VFO index (1..N-1) to secondary audio session ID
	secondaryOrphanSince map[string]time.Time       // Map of user_session_id to when its secondaries were first seen without a primary
	uuidSpectrumSessions map[string]string          // Map of user_session_id to PRIMARY spectrum session ID (enforces 1 primary spectrum per UUID; secondaries are never in here)
	uuidSecondarySpectra map[string]map[int]string  // Map of user_session_id to VFO index (1..N-1) to secondary spectrum session ID
	spectrumOrphanSince  map[string]time.Time       // Map of user_session_id to when its secondary spectra were first seen without a primary spectrum
	uuidAudioLastSeen    map[string]time.Time       // Map of user_session_id to time when audio session last closed (or spectrum-only connect time)
	userSessionBands     map[string]map[string]bool // Map of user_session_id to visited bands (cumulative across all sessions)
	userSessionModes     map[string]map[string]bool // Map of user_session_id to visited modes (cumulative across all sessions)
	rdnsCache            map[string]string          // Map of clientIP to resolved PTR hostname ("" = no record)
	rdnsResolved         map[string]bool            // Map of clientIP to whether lookup has completed
	rdnsMu               sync.RWMutex               // Separate mutex for rdns maps to avoid hot-path contention
	// Shared default spectrum channel — one radiod channel shared by all users at default params.
	// Both fields are protected by sm.mu (write lock required for create/destroy transitions).
	sharedDefaultChan  *SharedDefaultChannel            // The single shared channel (nil until first subscriber)
	ssrcToShared       map[uint32]*SharedDefaultChannel // SSRC → shared channel (for fast lookup in distributeSpectrum)
	mu                 sync.RWMutex
	config             *Config
	radiod             radiodController
	maxSessions        int
	timeout            time.Duration
	maxSessionTime     time.Duration          // Maximum time a session can exist (0 = unlimited)
	kickedUUIDTTL      time.Duration          // How long to remember kicked UUIDs (default 1 hour)
	prometheusMetrics  *PrometheusMetrics     // Prometheus metrics for tracking
	activityLogger     *SessionActivityLogger // Session activity logger for disk logging
	geoIPService       *GeoIPService          // GeoIP service for country lookups (optional)
	dxClusterWsHandler interface{}            // DXClusterWebSocketHandler for throughput tracking (interface to avoid import cycle)
	dailyTracker       *IPDailyTimeTracker    // Rolling 24-hour per-IP time budget tracker

	// sessionCreateLimiter throttles session creation churn per UUID (reconnect loops).
	// May be nil in tests that build a SessionManager literal; its methods tolerate that.
	sessionCreateLimiter *SessionCreateRateLimiter

	// Session event callbacks — called when a user connects or disconnects.
	// Only fires for real user sessions (non-internal, non-background).
	sessionEventHandlers []func(UserSessionEvent)
	sessionEventMu       sync.RWMutex
}

// OnSessionEvent registers a callback that fires when a user connects or disconnects.
// Safe to call before any sessions are created.
func (sm *SessionManager) OnSessionEvent(fn func(UserSessionEvent)) {
	if sm == nil || fn == nil {
		return
	}
	sm.sessionEventMu.Lock()
	sm.sessionEventHandlers = append(sm.sessionEventHandlers, fn)
	sm.sessionEventMu.Unlock()
}

// fireSessionEvent dispatches a UserSessionEvent to all registered handlers
// in a separate goroutine to avoid blocking the session lock.
func (sm *SessionManager) fireSessionEvent(evt UserSessionEvent) {
	sm.sessionEventMu.RLock()
	handlers := make([]func(UserSessionEvent), len(sm.sessionEventHandlers))
	copy(handlers, sm.sessionEventHandlers)
	sm.sessionEventMu.RUnlock()
	if len(handlers) == 0 {
		return
	}
	go func() {
		for _, fn := range handlers {
			fn(evt)
		}
	}()
}

// NewSessionManager creates a new session manager
func NewSessionManager(config *Config, radiod radiodController, geoIPService *GeoIPService) *SessionManager {
	sm := &SessionManager{
		sessions:             make(map[string]*Session),
		ssrcToSession:        make(map[uint32]*Session),
		kickedUUIDs:          make(map[string]time.Time),
		kickedUUIDLastLogged: make(map[string]time.Time),
		userSessionFirst:     make(map[string]time.Time),
		userSessionUUIDs:     make(map[string]int),
		ipToUUIDs:            make(map[string]map[string]bool),
		userAgents:           make(map[string]string),
		userAgentLastSeen:    make(map[string]time.Time),
		uuidToIP:             make(map[string]string),
		uuidAudioSessions:    make(map[string]string),
		uuidSecondaryAudio:   make(map[string]map[int]string),
		secondaryOrphanSince: make(map[string]time.Time),
		uuidSpectrumSessions: make(map[string]string),
		uuidSecondarySpectra: make(map[string]map[int]string),
		spectrumOrphanSince:  make(map[string]time.Time),
		uuidAudioLastSeen:    make(map[string]time.Time),
		userSessionBands:     make(map[string]map[string]bool),
		userSessionModes:     make(map[string]map[string]bool),
		rdnsCache:            make(map[string]string),
		rdnsResolved:         make(map[string]bool),
		ssrcToShared:         make(map[uint32]*SharedDefaultChannel),
		config:               config,
		radiod:               radiod,
		maxSessions:          config.Server.MaxSessions,
		timeout:              time.Duration(config.Server.SessionTimeout) * time.Second,
		maxSessionTime:       time.Duration(config.Server.MaxSessionTime) * time.Second,
		kickedUUIDTTL:        1 * time.Hour, // Remember kicked UUIDs for 1 hour
		prometheusMetrics:    nil,           // Will be set later if Prometheus is enabled
		geoIPService:         geoIPService,  // GeoIP service for country lookups
		dailyTracker:         NewIPDailyTimeTracker(),
		sessionCreateLimiter: NewSessionCreateRateLimiter(config.Server.SessionCreateRateLimit, config.Server.SessionCreateBurst),
	}

	// Start cleanup goroutine
	go sm.cleanupLoop()

	// Start max session time enforcement goroutine if configured
	if sm.maxSessionTime > 0 {
		go sm.maxSessionTimeLoop()
	}

	// Start daily time limit enforcement goroutine if configured
	if config.Server.MaxDailyTimePerIP > 0 {
		go sm.dailyTimeLoop()
	}

	// Start orphaned channel cleanup goroutine
	go sm.keepaliveAudioChannels()

	return sm
}

// SetPrometheusMetrics sets the Prometheus metrics instance for this session manager
func (sm *SessionManager) SetPrometheusMetrics(pm *PrometheusMetrics) {
	sm.prometheusMetrics = pm
}

// SetActivityLogger sets the session activity logger for this session manager
func (sm *SessionManager) SetActivityLogger(logger *SessionActivityLogger) {
	sm.activityLogger = logger
}

// SetDXClusterWebSocketHandler sets the DX cluster websocket handler for throughput tracking
func (sm *SessionManager) SetDXClusterWebSocketHandler(handler interface{}) {
	sm.dxClusterWsHandler = handler
}

// translateModeForRadiod translates UI mode names to radiod preset names
// This allows the UI to show user-friendly names while sending correct presets to radiod
func translateModeForRadiod(mode string) string {
	// FM modes use their own presets (not PM)
	// NFM (narrow FM) and FM (wide FM) are separate presets in radiod
	// All other modes pass through unchanged
	return mode
}

// checkSessionCreateRate applies the per-user session creation rate limit for the
// given channel kind ("audio" or "spectrum"). Internal sessions (no client IP,
// e.g. noise floor and decoders) and bypassed users are exempt.
//
// This catches reconnect loops that every other limit misses: conn_rate_limit is
// per-second so a slow loop slips under it, and the max_sessions* limits only count
// concurrent users, which a create/destroy cycle never exceeds.
func (sm *SessionManager) checkSessionCreateRate(kind, userSessionID, clientIP, password string) error {
	if clientIP == "" || sm.config.Server.IsIPTimeoutBypassed(clientIP, password) {
		return nil
	}

	allowed, shouldLog, violations := sm.sessionCreateLimiter.Allow(kind, userSessionID, clientIP)
	if allowed {
		return nil
	}

	if shouldLog {
		log.Printf("Session creation rate limit exceeded: %s session for UUID %s from IP %s (%d rejected attempts; limit %d/min, burst %d)",
			kind, userSessionID, clientIP, violations,
			sm.config.Server.SessionCreateRateLimit, sm.config.Server.SessionCreateBurst)
	}

	return fmt.Errorf("too many session attempts; please wait a moment before reconnecting")
}

// radiodChannelCapReachedLocked reports how many radiod channels are in use,
// and whether that is at maxRadiodChannels. The shared default spectrum channel
// counts as 1 radiod channel now, but each subscriber could create a private
// channel the moment they zoom/pan, so (sharedSubscribers - 1) is added to
// reserve capacity for that worst-case expansion. Caller holds sm.mu.
func (sm *SessionManager) radiodChannelCapReachedLocked() (int, bool) {
	currentChannels := len(sm.radiod.GetAllChannelStatus())
	if sm.sharedDefaultChan != nil && sm.sharedDefaultChan.active {
		extra := len(sm.sharedDefaultChan.subscribers) - 1
		if extra > 0 {
			currentChannels += extra
		}
	}
	return currentChannels, currentChannels >= maxRadiodChannels
}

// CreateSession creates a new session with a unique channel (default bandwidth)
func (sm *SessionManager) CreateSession(frequency uint64, mode string) (*Session, error) {
	return sm.CreateSessionWithBandwidth(frequency, mode, 3000, "", "", "") // Default 3000 Hz bandwidth
}

// CreateSessionWithIP creates a new session with IP tracking
func (sm *SessionManager) CreateSessionWithIP(frequency uint64, mode string, sourceIP, clientIP string) (*Session, error) {
	return sm.CreateSessionWithBandwidth(frequency, mode, 3000, sourceIP, clientIP, "")
}

// CreateSessionWithUserID creates a new session with IP tracking and user session ID
func (sm *SessionManager) CreateSessionWithUserID(frequency uint64, mode string, sourceIP, clientIP, userSessionID string) (*Session, error) {
	return sm.CreateSessionWithBandwidthAndPassword(frequency, mode, 3000, sourceIP, clientIP, userSessionID, "")
}

// CreateSessionWithBandwidth creates a new session with a unique channel and specified bandwidth
func (sm *SessionManager) CreateSessionWithBandwidth(frequency uint64, mode string, bandwidth int, sourceIP, clientIP, userSessionID string) (*Session, error) {
	return sm.CreateSessionWithBandwidthAndPassword(frequency, mode, bandwidth, sourceIP, clientIP, userSessionID, "")
}

// CreateSessionWithBandwidthAndPassword creates a new session with a unique channel, specified bandwidth, and bypass password
func (sm *SessionManager) CreateSessionWithBandwidthAndPassword(frequency uint64, mode string, bandwidth int, sourceIP, clientIP, userSessionID, password string) (*Session, error) {
	return sm.createAudioSession(frequency, mode, bandwidth, sourceIP, clientIP, userSessionID, password, 0)
}

// createAudioSession is CreateSessionWithBandwidthAndPassword for any VFO
// index.  vfo 0 is the ordinary (primary) audio session and behaves exactly as
// it always has; anything above is a secondary, which shares the one radiod
// channel per session but almost none of the bookkeeping -- the differences are
// marked inline and explained in session_secondary_audio.go.
func (sm *SessionManager) createAudioSession(frequency uint64, mode string, bandwidth int, sourceIP, clientIP, userSessionID, password string, vfo int) (*Session, error) {
	sm.mu.Lock()
	defer sm.mu.Unlock()

	if err := sm.checkHumanLocked(clientIP, userSessionID); err != nil {
		return nil, err
	}

	secondary := vfo > 0
	if secondary {
		// Before the rate bucket, so a refusal that will be refused again on
		// retry does not also spend one of the listener's creations.
		if err := sm.checkSecondaryAudioLocked(mode, clientIP, userSessionID, password, vfo); err != nil {
			return nil, err
		}
	}

	// Track first time we see this user_session_id
	if userSessionID != "" {
		if _, exists := sm.userSessionFirst[userSessionID]; !exists {
			sm.userSessionFirst[userSessionID] = time.Now()
		}
	}

	// Throttle session creation churn (reconnect loops) before doing any work.
	// Secondaries draw on a bucket of their own: a listener bringing up three
	// extra VFOs must not use up the creations their main audio needs to
	// reconnect, and a secondary stuck in a loop must not starve it either.
	createKind := "audio"
	if secondary {
		createKind = "audio2"
	}
	if err := sm.checkSessionCreateRate(createKind, userSessionID, clientIP, password); err != nil {
		return nil, err
	}

	// A blocked range is not served over IQ.  Raw complex baseband is precisely
	// what the block exists to withhold, and unlike a demodulated channel there
	// is nothing that can be substituted for it -- see applyBlockedAudio.
	// Bypassed and internal sessions never reach this: audioBlockedFor says so.
	if isIQModeName(mode) && sm.audioBlockedFor(frequency, clientIP, password) {
		return nil, fmt.Errorf("mode '%s' is not available on this frequency", mode)
	}

	// Check total radiod channel cap. radiod supports a maximum of maxRadiodChannels
	// channels; reject new user sessions when we are at or near that limit.
	// Internal sessions (empty clientIP) are exempt — background channels (noisefloor,
	// decoders, frequency-reference) must always be allowed to exist.
	//
	// The shared default spectrum channel counts as 1 radiod channel now, but each
	// subscriber could create a private channel the moment they zoom/pan. We therefore
	// add (sharedSubscribers - 1) to the current count to reserve capacity for that
	// worst-case expansion.
	if clientIP != "" {
		if currentChannels, full := sm.radiodChannelCapReachedLocked(); full {
			return nil, fmt.Errorf("radiod channel limit reached (%d/%d); try again later",
				currentChannels, maxRadiodChannels)
		}
	}

	// Check session limit based on unique user_session_ids
	// Skip this check if the IP is in the bypass list OR if this is an internal session (no IP)
	// Internal sessions (noise floor, decoders) have empty ClientIP and should not count towards user limits
	//
	// A secondary skips the user limits: it exists only alongside a live
	// primary on the same UUID, which already holds that UUID's slot.  The
	// daily budget is per IP and still applies.
	if secondary {
		if clientIP != "" && !sm.config.Server.IsIPTimeoutBypassed(clientIP, password) &&
			sm.config.Server.MaxDailyTimePerIP > 0 && sm.dailyTracker.IsLimitExceeded(clientIP, sm.config.Server.MaxDailyTimePerIP) {
			return nil, fmt.Errorf("daily time limit exceeded for your IP address (%d minutes per 24 hours)", sm.config.Server.MaxDailyTimePerIP/60)
		}
	} else if clientIP != "" && !sm.config.Server.IsIPTimeoutBypassed(clientIP, password) {
		// If userSessionID is empty, treat as a unique user for each session
		if userSessionID == "" {
			// No UUID provided - count as unique user per session (legacy behavior)
			if len(sm.sessions) >= sm.maxSessions {
				return nil, fmt.Errorf("maximum unique users reached (%d)", sm.maxSessions)
			}
		} else {
			// UUID provided - check if this is a new unique user.
			// Use canAcceptNewUUIDLocked which counts only non-bypassed users,
			// so internal/bypassed sessions don't consume slots for real users.
			if !sm.canAcceptNewUUIDLocked(userSessionID) {
				return nil, fmt.Errorf("maximum unique users reached (%d)", sm.maxSessions)
			}
			// Existing user can create additional sessions (audio + spectrum)
		}

		// Check rolling 24-hour per-IP time budget
		if sm.config.Server.MaxDailyTimePerIP > 0 && sm.dailyTracker.IsLimitExceeded(clientIP, sm.config.Server.MaxDailyTimePerIP) {
			return nil, fmt.Errorf("daily time limit exceeded for your IP address (%d minutes per 24 hours)", sm.config.Server.MaxDailyTimePerIP/60)
		}
	}

	// Check if we've reached the maximum unique UUIDs per IP (if configured)
	// Skip this check if the IP is in the bypass list
	if !secondary && sm.config.Server.MaxSessionsIP > 0 && clientIP != "" && userSessionID != "" {
		if !sm.config.Server.IsIPTimeoutBypassed(clientIP, password) {
			// Check if this is a new UUID for this IP
			if uuidSet, exists := sm.ipToUUIDs[clientIP]; exists {
				// IP exists, check if UUID is new
				if !uuidSet[userSessionID] {
					// New UUID for this IP, check limit
					if len(uuidSet) >= sm.config.Server.MaxSessionsIP {
						// Log debug info about which UUIDs are registered for this IP
						uuidList := make([]string, 0, len(uuidSet))
						for uuid := range uuidSet {
							uuidList = append(uuidList, uuid)
						}
						log.Printf("DEBUG AUDIO: IP %s has %d UUIDs: %v (trying to add: %s, password provided: %v, bypass check: %v)",
							clientIP, len(uuidSet), uuidList, userSessionID, password != "", sm.config.Server.IsIPTimeoutBypassed(clientIP, password))
						return nil, fmt.Errorf("maximum unique users per IP reached (%d)", sm.config.Server.MaxSessionsIP)
					}
				}
			}
			// If IP doesn't exist yet or UUID already exists for this IP, allow it
		}
	}

	// Check if this UUID already has an audio session at this index.
	// If so, replace it (allows reconnection after disconnection).  A secondary
	// replaces only its own index, never the primary or another secondary.
	if secondary {
		if existingSessionID, exists := sm.uuidSecondaryAudio[userSessionID][vfo]; exists {
			log.Printf("Replacing existing VFO %d audio session %s for UUID %s (reconnection detected)", vfo, existingSessionID, userSessionID)
			sm.mu.Unlock()
			if err := sm.DestroySession(existingSessionID); err != nil {
				log.Printf("Warning: failed to destroy old VFO %d audio session %s: %v", vfo, existingSessionID, err)
			}
			sm.mu.Lock()
			// The primary may have gone while the lock was down.
			if _, ok := sm.uuidAudioSessions[userSessionID]; !ok {
				return nil, errSecondaryNoPrimary
			}
		}
	} else if userSessionID != "" {
		if existingSessionID, exists := sm.uuidAudioSessions[userSessionID]; exists {
			log.Printf("Replacing existing audio session %s for UUID %s (reconnection detected)", existingSessionID, userSessionID)
			// Unlock before calling DestroySession to avoid deadlock
			sm.mu.Unlock()
			if err := sm.DestroySession(existingSessionID); err != nil {
				log.Printf("Warning: failed to destroy old audio session %s: %v", existingSessionID, err)
			}
			// Re-lock after destroying the old session
			sm.mu.Lock()
		}
	}

	// Generate unique session ID and channel name
	sessionID := uuid.New().String()
	channelName := fmt.Sprintf("ubersdr-%s", sessionID[:8])

	// Generate random SSRC for this session
	// Each user gets their own radiod channel with unique SSRC
	// This allows multiple users to listen to the same frequency independently
	ssrc, err := allocateSSRC(func(candidate uint32) bool {
		_, exists := sm.ssrcToSession[candidate]
		return exists
	})
	if err != nil {
		return nil, err
	}

	// Get sample rate for mode
	sampleRate := sm.config.Audio.GetSampleRateForMode(mode)

	// Determine number of channels based on mode
	// IQ modes use stereo (I and Q channels), all others use mono
	channels := 1
	if mode == "iq" || mode == "iq48" || mode == "iq96" || mode == "iq192" || mode == "iq384" {
		channels = 2
	}

	// Create session with default bandwidth edges (50 Hz to bandwidth Hz for SSB)
	session := &Session{
		ID:            sessionID,
		ChannelName:   channelName,
		SSRC:          ssrc,
		Frequency:     frequency,
		Mode:          mode,
		Bandwidth:     bandwidth,
		BandwidthLow:  50,        // Default low edge
		BandwidthHigh: bandwidth, // Default high edge
		SampleRate:    sampleRate,
		Channels:      channels,
		CreatedAt:     time.Now(),
		LastActive:    time.Now(),
		// The audio gate starts disabled, as the field comment promises.
		//
		// Without this the zero value is an active 0 dB threshold, and an
		// active gate closes whenever the SNR reading is unavailable -- which
		// audioGateAllows does deliberately, since an absent reading must not
		// be treated as a loud one. A session that never asked for a squelch
		// would fall silent as soon as radiod had not supplied a channel status
		// or filter bandwidth. The native path assigns these from its connect
		// parameters and so never saw it; any other caller would.
		AudioGateMinSNR:   audioGateDisabled,
		AudioGateMinPower: audioGateDisabled,
		AudioChan:         make(chan AudioPacket, 100), // Buffer 100 audio packets
		Done:              make(chan struct{}),
		SourceIP:          sourceIP,
		ClientIP:          clientIP,
		UserSessionID:     userSessionID,
		BypassPassword:    password, // Store the password in the session
		VisitedBands:      make(map[string]bool),
		VisitedModes:      make(map[string]bool),
		VFO:               vfo,
		IsSecondary:       secondary,
		// Internal sessions (noise floor, frequency reference) and bypassed
		// listeners are never served the blocked-range announcement.
		blockExempt: clientIP == "" || sm.config.Server.IsIPTimeoutBypassed(clientIP, password),
	}

	// Track initial band and mode in per-session maps
	band := frequencyToBand(float64(frequency))
	if band != "" {
		session.VisitedBands[band] = true
	}
	// Don't track spectrum mode or invalid modes
	if mode != "" && mode != "spectrum" {
		session.VisitedModes[mode] = true
	}

	// Also track in UUID-level maps (must be done while holding sm.mu lock, which we already have)
	if userSessionID != "" {
		if sm.userSessionBands[userSessionID] == nil {
			sm.userSessionBands[userSessionID] = make(map[string]bool)
		}
		if sm.userSessionModes[userSessionID] == nil {
			sm.userSessionModes[userSessionID] = make(map[string]bool)
		}
		if band != "" {
			sm.userSessionBands[userSessionID][band] = true
		}
		// Don't track spectrum mode or invalid modes
		if mode != "" && mode != "spectrum" {
			sm.userSessionModes[userSessionID][mode] = true
		}
	}

	// Perform GeoIP lookup if service is available and we have a client IP
	if sm.geoIPService != nil && clientIP != "" {
		session.Country, session.CountryCode = sm.geoIPService.LookupSafe(clientIP)
	}

	// Translate mode for radiod (e.g., "fm" -> "pm")
	radiodMode := translateModeForRadiod(mode)

	// Create radiod channel with unique random SSRC and bandwidth
	// For wide IQ modes (iq48, iq96, iq192, iq384), don't send bandwidth - use preset values
	// Check if this is a wide IQ mode
	wideIQModes := map[string]bool{
		"iq48": true, "iq96": true, "iq192": true, "iq384": true,
	}

	if wideIQModes[mode] {
		// Wide IQ mode - create channel without bandwidth parameter (use preset)
		// We pass 0 for bandwidth which signals radiod to use preset values
		if err := sm.radiod.CreateChannelWithBandwidth(channelName, frequency, radiodMode, sampleRate, ssrc, 0); err != nil {
			return nil, fmt.Errorf("failed to create radiod channel: %w", err)
		}
		log.Printf("WIDEIQ_CREATE_CHANNEL: mode=%s channel=%s ssrc=0x%08x", mode, channelName, ssrc)
	} else {
		// Normal mode - create channel with specified bandwidth
		if err := sm.radiod.CreateChannelWithBandwidth(channelName, frequency, radiodMode, sampleRate, ssrc, bandwidth); err != nil {
			return nil, fmt.Errorf("failed to create radiod channel: %w", err)
		}
	}

	sm.sessions[sessionID] = session
	sm.ssrcToSession[ssrc] = session

	// Record session start for rolling 24-hour per-IP time tracking.
	// Keyed by (ip, uuid) so audio+spectrum under the same UUID share one clock.
	if clientIP != "" && userSessionID != "" {
		sm.dailyTracker.RecordSessionStart(clientIP, userSessionID)
	}

	// Track if this is a new UUID (for activity logging)
	isNewUUID := false
	hadAudioBefore := false
	if userSessionID != "" {
		if _, exists := sm.userSessionUUIDs[userSessionID]; !exists {
			isNewUUID = true
		} else {
			// Existing UUID - check if they already had an audio session
			if _, exists := sm.uuidAudioSessions[userSessionID]; exists {
				hadAudioBefore = true
			}
		}
		sm.userSessionUUIDs[userSessionID]++
		// Track audio session for this UUID.  uuidAudioSessions is primaries
		// only: reconnect detection, the spectrum-only eviction and
		// HasActiveAudioSession all mean "the listener's audio", and a
		// secondary standing in for it would confuse every one of them.
		if secondary {
			if sm.uuidSecondaryAudio[userSessionID] == nil {
				sm.uuidSecondaryAudio[userSessionID] = make(map[int]string)
			}
			sm.uuidSecondaryAudio[userSessionID][vfo] = sessionID
		} else {
			sm.uuidAudioSessions[userSessionID] = sessionID
		}
	}

	// Track IP to UUID mapping
	if clientIP != "" && userSessionID != "" {
		if sm.ipToUUIDs[clientIP] == nil {
			sm.ipToUUIDs[clientIP] = make(map[string]bool)
		}
		sm.ipToUUIDs[clientIP][userSessionID] = true
	}

	if DebugMode {
		log.Printf("DEBUG: Session registered in ssrcToSession map: SSRC 0x%08x -> Session %s", ssrc, sessionID)
		log.Printf("DEBUG: Total sessions: %d, Total SSRC mappings: %d, Unique users: %d",
			len(sm.sessions), len(sm.ssrcToSession), len(sm.userSessionUUIDs))
	}

	log.Printf("Session created: %s (channel: %s, SSRC: 0x%08x, freq: %d Hz, mode: %s, bandwidth: %d Hz, user: %s, vfo: %d)",
		sessionID, channelName, ssrc, frequency, mode, bandwidth, userSessionID, vfo)

	// A secondary is not a user arriving: the primary already logged and
	// announced them.
	if secondary {
		return session, nil
	}

	// Log session activity if this is a NEW UUID OR if adding audio to existing spectrum-only session
	if sm.activityLogger != nil && (isNewUUID || !hadAudioBefore) {
		if err := sm.activityLogger.LogSessionCreated(userSessionID); err != nil {
			log.Printf("Warning: failed to log session creation: %v", err)
		}
	}

	// Fire session connect notification for real user sessions (skip internal/background)
	if clientIP != "" && (isNewUUID || !hadAudioBefore) {
		country := session.Country
		countryCode := session.CountryCode
		regularUsers := sm.getNonBypassedUserCountLocked()
		bypassedUsers := sm.getBypassedUserCountLocked()
		sm.fireSessionEvent(UserSessionEvent{
			Action:        UserSessionConnected,
			ClientIP:      clientIP,
			Country:       country,
			CountryCode:   countryCode,
			UserAgent:     session.UserAgent,
			UserSessionID: userSessionID,
			Frequency:     frequency,
			Mode:          mode,
			Time:          session.CreatedAt,
			Bypassed:      sm.config.Server.IsIPTimeoutBypassed(clientIP, password),
			RegularUsers:  regularUsers,
			MaxSessions:   sm.config.Server.MaxSessions,
			BypassedUsers: bypassedUsers,
		})
	}

	return session, nil
}

// CreateSpectrumSession creates a new spectrum session with default parameters
// Users can only adjust frequency (pan) and bin_bw (zoom), bin_count is fixed
func (sm *SessionManager) CreateSpectrumSession() (*Session, error) {
	return sm.CreateSpectrumSessionWithIP("", "")
}

// CreateSpectrumSessionWithIP creates a new spectrum session with IP tracking
func (sm *SessionManager) CreateSpectrumSessionWithIP(sourceIP, clientIP string) (*Session, error) {
	return sm.createSpectrumSessionWithUserIDAndPassword(sourceIP, clientIP, "", "")
}

// CreateSpectrumSessionWithUserID creates a new spectrum session with IP tracking and user session ID
func (sm *SessionManager) CreateSpectrumSessionWithUserID(sourceIP, clientIP, userSessionID string) (*Session, error) {
	return sm.createSpectrumSessionWithUserIDAndPassword(sourceIP, clientIP, userSessionID, "")
}

// CreateSpectrumSessionWithUserIDAndPassword creates a new spectrum session with IP tracking, user session ID, and bypass password
func (sm *SessionManager) CreateSpectrumSessionWithUserIDAndPassword(sourceIP, clientIP, userSessionID, password string) (*Session, error) {
	return sm.createSpectrumSessionWithUserIDAndPassword(sourceIP, clientIP, userSessionID, password)
}

// createSpectrumSessionWithUserIDAndPassword is the internal implementation
func (sm *SessionManager) createSpectrumSessionWithUserIDAndPassword(sourceIP, clientIP, userSessionID, password string) (*Session, error) {
	return sm.createSpectrumSession(sourceIP, clientIP, userSessionID, password, 0)
}

// createSpectrumSession is createSpectrumSessionWithUserIDAndPassword for any
// VFO index.  vfo 0 is the ordinary (primary) spectrum and behaves exactly as
// it always has; anything above is a secondary spectrum, which has its own
// radiod channel but almost none of the bookkeeping -- the differences are
// marked inline and explained in session_secondary_spectrum.go.
func (sm *SessionManager) createSpectrumSession(sourceIP, clientIP, userSessionID, password string, vfo int) (*Session, error) {
	sm.mu.Lock()
	defer sm.mu.Unlock()

	if err := sm.checkHumanLocked(clientIP, userSessionID); err != nil {
		return nil, err
	}

	secondary := vfo > 0
	if secondary {
		// Before the rate bucket, as for a secondary audio session: a refusal
		// that will be refused again on retry must not spend a creation.
		if err := sm.checkSecondarySpectrumLocked(clientIP, userSessionID, password, vfo); err != nil {
			return nil, err
		}
	}

	// Track first time we see this user_session_id
	if userSessionID != "" {
		if _, exists := sm.userSessionFirst[userSessionID]; !exists {
			sm.userSessionFirst[userSessionID] = time.Now()
		}
	}

	// Throttle session creation churn (reconnect loops) before doing any work.
	// Secondaries draw on a bucket of their own, for the reason the audio ones
	// do: extra tiles coming up must not use up the creations the main
	// spectrum needs to reconnect.
	createKind := "spectrum"
	if secondary {
		createKind = "spectrum2"
	}
	if err := sm.checkSessionCreateRate(createKind, userSessionID, clientIP, password); err != nil {
		return nil, err
	}

	// Check session limit based on unique user_session_ids
	// Skip this check if the IP is in the bypass list OR if this is an internal session (no IP)
	// Internal sessions (noise floor, decoders) have empty ClientIP and should not count towards user limits
	// Check total radiod channel cap. radiod supports a maximum of maxRadiodChannels
	// channels; reject new user sessions when we are at or near that limit.
	// Internal sessions (empty clientIP) are exempt — background channels (noisefloor,
	// decoders, frequency-reference) must always be allowed to exist.
	//
	// The shared default spectrum channel counts as 1 radiod channel now, but each
	// subscriber could create a private channel the moment they zoom/pan. We therefore
	// add (sharedSubscribers - 1) to the current count to reserve capacity for that
	// worst-case expansion.
	if clientIP != "" {
		if currentChannels, full := sm.radiodChannelCapReachedLocked(); full {
			return nil, fmt.Errorf("radiod channel limit reached (%d/%d); try again later",
				currentChannels, maxRadiodChannels)
		}
	}

	log.Printf("DEBUG SPECTRUM: Checking limits for IP %s, UUID %s, password provided: %v, bypass result: %v",
		clientIP, userSessionID, password != "", sm.config.Server.IsIPTimeoutBypassed(clientIP, password))
	// A secondary skips the user limits: it exists only alongside a live
	// primary spectrum on the same UUID, which already holds that UUID's
	// slot.  The daily budget is per IP and still applies.
	if secondary {
		if clientIP != "" && !sm.config.Server.IsIPTimeoutBypassed(clientIP, password) &&
			sm.config.Server.MaxDailyTimePerIP > 0 && sm.dailyTracker.IsLimitExceeded(clientIP, sm.config.Server.MaxDailyTimePerIP) {
			return nil, fmt.Errorf("daily time limit exceeded for your IP address (%d minutes per 24 hours)", sm.config.Server.MaxDailyTimePerIP/60)
		}
	} else if clientIP != "" && !sm.config.Server.IsIPTimeoutBypassed(clientIP, password) {
		// If userSessionID is empty, treat as a unique user for each session
		if userSessionID == "" {
			// No UUID provided - count as unique user per session (legacy behavior)
			if len(sm.sessions) >= sm.maxSessions {
				return nil, fmt.Errorf("maximum unique users reached (%d)", sm.maxSessions)
			}
		} else {
			// UUID provided - check if this is a new unique user.
			// Use canAcceptNewUUIDLocked which counts only non-bypassed users,
			// so internal/bypassed sessions don't consume slots for real users.
			if !sm.canAcceptNewUUIDLocked(userSessionID) {
				return nil, fmt.Errorf("maximum unique users reached (%d)", sm.maxSessions)
			}
			// Existing user can create additional sessions (audio + spectrum)
		}

		// Check rolling 24-hour per-IP time budget
		if sm.config.Server.MaxDailyTimePerIP > 0 && sm.dailyTracker.IsLimitExceeded(clientIP, sm.config.Server.MaxDailyTimePerIP) {
			return nil, fmt.Errorf("daily time limit exceeded for your IP address (%d minutes per 24 hours)", sm.config.Server.MaxDailyTimePerIP/60)
		}
	}

	// Check if this UUID already has a spectrum session
	// If so, we'll replace it (allows reconnection after disconnection)
	// We need to check this BEFORE the IP limit check because replacing an existing
	// session shouldn't count as a new UUID for IP limit purposes
	isReplacingExistingSession := false
	if !secondary && userSessionID != "" {
		if _, exists := sm.uuidSpectrumSessions[userSessionID]; exists {
			isReplacingExistingSession = true
		}
	}

	// Check if we've reached the maximum unique UUIDs per IP (if configured)
	// Skip this check if the IP is in the bypass list OR if we're replacing an existing session
	if !secondary && sm.config.Server.MaxSessionsIP > 0 && clientIP != "" && userSessionID != "" && !isReplacingExistingSession {
		if !sm.config.Server.IsIPTimeoutBypassed(clientIP, password) {
			// Check if this is a new UUID for this IP
			if uuidSet, exists := sm.ipToUUIDs[clientIP]; exists {
				// IP exists, check if UUID is new
				if !uuidSet[userSessionID] {
					// New UUID for this IP, check limit
					if len(uuidSet) >= sm.config.Server.MaxSessionsIP {
						// Log debug info about which UUIDs are registered for this IP
						uuidList := make([]string, 0, len(uuidSet))
						for uuid := range uuidSet {
							uuidList = append(uuidList, uuid)
						}
						log.Printf("DEBUG SPECTRUM: IP %s has %d UUIDs: %v (trying to add: %s, password provided: %v, bypass check: %v)",
							clientIP, len(uuidSet), uuidList, userSessionID, password != "", sm.config.Server.IsIPTimeoutBypassed(clientIP, password))
						return nil, fmt.Errorf("maximum unique users per IP reached (%d)", sm.config.Server.MaxSessionsIP)
					}
				}
			}
			// If IP doesn't exist yet or UUID already exists for this IP, allow it
		}
	}

	// A secondary replaces only its own index, never the primary or another
	// secondary.  A loop, because the lock is down while the old one is
	// destroyed: another connect for the same index may register in that gap,
	// and overwriting its map entry would leave it running untracked -- out of
	// reach of the orphan reaper, which works from the map.
	for secondary {
		existingSessionID, exists := sm.uuidSecondarySpectra[userSessionID][vfo]
		if !exists {
			break // the index is free
		}
		log.Printf("Replacing existing VFO %d spectrum session %s for UUID %s (reconnection detected)", vfo, existingSessionID, userSessionID)
		sm.mu.Unlock()
		if err := sm.DestroySession(existingSessionID); err != nil {
			log.Printf("Warning: failed to destroy old VFO %d spectrum session %s: %v", vfo, existingSessionID, err)
		}
		sm.mu.Lock()
		// The primary may have gone while the lock was down.
		if _, ok := sm.uuidSpectrumSessions[userSessionID]; !ok {
			return nil, errSecondarySpectrumNoPrimary
		}
		// A destroy that failed leaves the entry in place; the next pass would
		// find it again and spin.
		if sm.uuidSecondarySpectra[userSessionID][vfo] == existingSessionID {
			if _, alive := sm.sessions[existingSessionID]; !alive {
				delete(sm.uuidSecondarySpectra[userSessionID], vfo)
			} else {
				return nil, fmt.Errorf("could not replace VFO %d spectrum session", vfo)
			}
		}
	}

	// Now actually replace the existing spectrum session if needed
	if userSessionID != "" && isReplacingExistingSession {
		if existingSessionID, exists := sm.uuidSpectrumSessions[userSessionID]; exists {
			log.Printf("Replacing existing spectrum session %s for UUID %s (reconnection detected)", existingSessionID, userSessionID)
			// Unlock before calling DestroySession to avoid deadlock
			sm.mu.Unlock()
			if err := sm.DestroySession(existingSessionID); err != nil {
				log.Printf("Warning: failed to destroy old spectrum session %s: %v", existingSessionID, err)
			}
			// Re-lock after destroying the old session
			sm.mu.Lock()
		}
	}

	// Generate unique session ID and channel name
	sessionID := uuid.New().String()
	channelName := fmt.Sprintf("spectrum-%s", sessionID[:8])

	// Generate random SSRC for this spectrum session
	ssrc, err := allocateSSRC(func(candidate uint32) bool {
		_, exists := sm.ssrcToSession[candidate]
		return exists
	})
	if err != nil {
		return nil, err
	}

	// Use default parameters from config
	frequency := sm.config.Spectrum.Default.CenterFrequency
	binCount := sm.config.Spectrum.Default.BinCount
	binBandwidth := sm.config.Spectrum.Default.BinBandwidth

	// Validate the shared spectrum centre against what this receiver covers. The
	// fallback is the middle of the span — the only centre that puts both edges of a
	// full-span view where they belong (15 MHz on a 30 MHz receiver, 30 MHz on a
	// 60 MHz one), not a fixed 15 MHz.
	rx := sm.config.Receiver
	if frequency < rx.MinFreq() || frequency > rx.MaxFreq() {
		log.Printf("WARNING: Invalid spectrum center frequency %d Hz in config (must be %d–%d Hz), using fallback %d Hz",
			frequency, rx.MinFreq(), rx.MaxFreq(), rx.Centre())
		frequency = rx.Centre()
	}

	// Create spectrum session
	session := &Session{
		ID:             sessionID,
		ChannelName:    channelName,
		SSRC:           ssrc,
		Frequency:      frequency,
		Mode:           "spectrum",
		IsSpectrum:     true,
		VFO:            vfo,
		IsSecondary:    secondary,
		BinCount:       binCount,
		BinBandwidth:   binBandwidth,
		CreatedAt:      time.Now(),
		LastActive:     time.Now(),
		SpectrumChan:   make(chan []float32, 30), // Buffer spectrum updates (increased from 10 to 30 for better performance with many users)
		Done:           make(chan struct{}),
		SourceIP:       sourceIP,
		ClientIP:       clientIP,
		UserSessionID:  userSessionID,
		BypassPassword: password, // Store the password in the session
		VisitedBands:   make(map[string]bool),
		VisitedModes:   make(map[string]bool),
	}

	// Note: Spectrum sessions don't track bands/modes because they only show
	// the waterfall center frequency, not actual tuned frequencies

	// Perform GeoIP lookup if service is available and we have a client IP
	if sm.geoIPService != nil && clientIP != "" {
		session.Country, session.CountryCode = sm.geoIPService.LookupSafe(clientIP)
	}

	// Decide whether to use the shared default channel or create a private one.
	// We use the shared channel when the session parameters exactly match the
	// configured defaults (i.e. the user has not zoomed or panned yet).
	if sm.isAtDefaultSpectrumParams(frequency, binBandwidth, binCount) {
		// ── Shared channel path ──────────────────────────────────────────────
		if err := sm.subscribeToSharedChannel(session); err != nil {
			return nil, err
		}
		sm.sessions[sessionID] = session
		// NOTE: shared subscribers are NOT added to ssrcToSession — distributeSpectrum
		// uses ssrcToShared for fan-out instead.
		sdc := sm.sharedDefaultChan
		log.Printf("Spectrum session created (shared channel): %s (SSRC: 0x%08x, freq: %d Hz, bins: %d, bw: %.1f Hz, user: %s, subscribers: %d)",
			sessionID, sdc.ssrc, frequency, binCount, binBandwidth, userSessionID, len(sdc.subscribers))
	} else {
		// ── Private channel path ─────────────────────────────────────────────
		//
		// Stamped as commanded before the create goes out, so the first status
		// packet — which may well have been generated before radiod got round to
		// creating the channel — is not read as radiod ignoring us.
		session.spectrumSentAt = time.Now()
		if err := sm.radiod.CreateSpectrumChannel(channelName, frequency, binCount, binBandwidth, ssrc, radiodSpectrumCrossoverHz); err != nil {
			return nil, fmt.Errorf("failed to create radiod spectrum channel: %w", err)
		}
		sm.sessions[sessionID] = session
		sm.ssrcToSession[ssrc] = session
		log.Printf("Spectrum session created (private channel): %s (SSRC: 0x%08x, freq: %d Hz, bins: %d, bw: %.1f Hz, user: %s)",
			sessionID, ssrc, frequency, binCount, binBandwidth, userSessionID)
	}

	// Track if this is a new UUID (for activity logging)
	isNewUUID := false
	hadSpectrumBefore := false
	if userSessionID != "" {
		if _, exists := sm.userSessionUUIDs[userSessionID]; !exists {
			isNewUUID = true
		} else {
			// Existing UUID - check if they already had a spectrum session
			if _, exists := sm.uuidSpectrumSessions[userSessionID]; exists {
				hadSpectrumBefore = true
			}
		}
		sm.userSessionUUIDs[userSessionID]++
		// Track spectrum session for this UUID.  uuidSpectrumSessions is
		// primaries only: reconnect detection, the spectrum-only eviction and
		// the Kiwi waterfall sync all mean "the listener's spectrum".
		if secondary {
			if sm.uuidSecondarySpectra[userSessionID] == nil {
				sm.uuidSecondarySpectra[userSessionID] = make(map[int]string)
			}
			sm.uuidSecondarySpectra[userSessionID][vfo] = sessionID
		} else {
			sm.uuidSpectrumSessions[userSessionID] = sessionID

			// If this UUID has no audio session and no existing audio-last-seen timestamp,
			// start the spectrum-only eviction timer now (UUID connected without audio).
			if _, hasAudio := sm.uuidAudioSessions[userSessionID]; !hasAudio {
				if _, exists := sm.uuidAudioLastSeen[userSessionID]; !exists {
					sm.uuidAudioLastSeen[userSessionID] = time.Now()
				}
			}
		}
	}

	// Track IP to UUID mapping
	if clientIP != "" && userSessionID != "" {
		if sm.ipToUUIDs[clientIP] == nil {
			sm.ipToUUIDs[clientIP] = make(map[string]bool)
		}
		sm.ipToUUIDs[clientIP][userSessionID] = true
	}

	// Record session start for rolling 24-hour per-IP time tracking.
	// Keyed by (ip, uuid) so audio+spectrum under the same UUID share one clock.
	if clientIP != "" && userSessionID != "" {
		sm.dailyTracker.RecordSessionStart(clientIP, userSessionID)
	}

	// A secondary is not a user arriving: the primary spectrum already did.
	if secondary {
		return session, nil
	}

	// Log session activity if this is a NEW UUID OR if adding spectrum to existing audio-only session
	if sm.activityLogger != nil && (isNewUUID || !hadSpectrumBefore) {
		if err := sm.activityLogger.LogSessionCreated(userSessionID); err != nil {
			log.Printf("Warning: failed to log spectrum session creation: %v", err)
		}
	}

	return session, nil
}

// isAtDefaultSpectrumParams returns true when the given spectrum parameters exactly match
// the configured defaults (i.e. the user is at the fully-zoomed-out default view).
// Called with sm.mu held (read or write).
func (sm *SessionManager) isAtDefaultSpectrumParams(frequency uint64, binBandwidth float64, binCount int) bool {
	def := sm.config.Spectrum.Default
	return frequency == def.CenterFrequency &&
		binBandwidth == def.BinBandwidth &&
		binCount == def.BinCount
}

// subscribeToSharedChannel adds a session to the shared default spectrum channel,
// creating the radiod channel on-demand if it does not yet exist.
// Must be called with sm.mu held as a write lock.
// On success the session's SSRC, ChannelName and IsSharedSubscriber fields are updated.
func (sm *SessionManager) subscribeToSharedChannel(session *Session) error {
	sdc := sm.sharedDefaultChan
	if sdc == nil || !sdc.active {
		// First subscriber — spin up the shared radiod channel.
		sharedSSRC, err := allocateSSRC(func(candidate uint32) bool {
			_, inSession := sm.ssrcToSession[candidate]
			_, inShared := sm.ssrcToShared[candidate]
			return inSession || inShared
		})
		if err != nil {
			return err
		}
		def := sm.config.Spectrum.Default
		sharedName := fmt.Sprintf("spectrum-shared-%08x", sharedSSRC)
		if err := sm.radiod.CreateSpectrumChannel(sharedName, def.CenterFrequency, def.BinCount, def.BinBandwidth, sharedSSRC, radiodSpectrumCrossoverHz); err != nil {
			return fmt.Errorf("failed to create shared radiod spectrum channel: %w", err)
		}
		sdc = &SharedDefaultChannel{
			active:      true,
			ssrc:        sharedSSRC,
			channelName: sharedName,
			subscribers: make(map[string]*Session),
		}
		sm.sharedDefaultChan = sdc
		sm.ssrcToShared[sharedSSRC] = sdc
		log.Printf("Shared default spectrum channel created: %s (SSRC: 0x%08x)", sharedName, sharedSSRC)
	}
	session.SSRC = sdc.ssrc
	session.ChannelName = sdc.channelName
	session.IsSharedSubscriber = true
	sdc.mu.Lock()
	sdc.subscribers[session.ID] = session
	sdc.mu.Unlock()
	return nil
}

// UpdateSpectrumSession updates spectrum parameters (for zoom/pan).
// Supports dynamic bin_count adjustment for deep zoom levels beyond 256x.
//
// If the session is currently a shared-channel subscriber and the new parameters
// differ from the defaults, the session is transparently migrated to a private
// radiod channel so that only this user sees the zoomed view.
// crossoverUnchanged asks a spectrum update to leave the channel on whichever of
// radiod's two algorithms it is already using. 0 cannot mean this -- it is how a
// wideband request is expressed -- so the sentinel is negative.
const crossoverUnchanged = -1.0

// UpdateSpectrumSession updates a spectrum session's geometry, leaving radiod on
// its default crossover -- which is what every caller but the WebSDR waterfall
// wants, and is exactly the behaviour they had before CROSSOVER was sent at all.
func (sm *SessionManager) UpdateSpectrumSession(sessionID string, frequency uint64, binBandwidth float64, binCount int) error {
	return sm.updateSpectrumSession(sessionID, frequency, binBandwidth, binCount, radiodSpectrumCrossoverHz, false)
}

// UpdateSpectrumSessionWithCrossover also chooses which of radiod's two spectrum
// algorithms runs. See websdrSpectrumParams: at most zoom levels the
// downconverter is far cheaper than the front-end-wide FFT, but reaching it
// means a bin bandwidth radiod would otherwise route to the wideband path.
func (sm *SessionManager) UpdateSpectrumSessionWithCrossover(sessionID string, frequency uint64, binBandwidth float64, binCount int, crossover float64) error {
	return sm.updateSpectrumSession(sessionID, frequency, binBandwidth, binCount, crossover, true)
}

func (sm *SessionManager) updateSpectrumSession(sessionID string, frequency uint64, binBandwidth float64, binCount int, crossover float64, setCrossover bool) error {
	session, ok := sm.GetSession(sessionID)
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}

	if !session.IsSpectrum {
		return fmt.Errorf("session %s is not a spectrum session", sessionID)
	}

	// Validate frequency if provided - must be inside what this receiver covers
	rx := sm.config.Receiver
	if frequency > 0 && (frequency < rx.MinFreq() || frequency > rx.MaxFreq()) {
		return fmt.Errorf("invalid spectrum frequency %d Hz (must be %d–%d Hz)", frequency, rx.MinFreq(), rx.MaxFreq())
	}

	// Compute the effective new parameters (fall back to current values for zeros).
	session.mu.RLock()
	newFreq := session.Frequency
	newBinBW := session.BinBandwidth
	newBinCount := session.BinCount
	session.mu.RUnlock()
	if frequency > 0 {
		newFreq = frequency
	}
	if binBandwidth > 0 {
		newBinBW = binBandwidth
	}
	if binCount > 0 {
		newBinCount = binCount
	}

	// Keep the whole view inside the band, not just its centre.
	//
	// The check above bounds the centre and says nothing about the span it is
	// paired with, and the three ways in here each supply one of the two and
	// leave the other as it was: the connect handler applies an initial
	// frequency while keeping whatever zoom the session had, the zoom handler
	// does the reverse, and a pan supplies only a frequency. So a client
	// resuming at 1.19 MHz with no bin bandwidth was given 1.19 MHz paired with
	// the full-span default — a 30 MHz window whose left edge sits at
	// -13.8 MHz. radiod has no such bins and the client cannot draw them, but
	// nothing refused it, and the impossible view came straight back in the
	// first config message.
	//
	// The rule is the client's clampCenter, deliberately: the two have to agree
	// or a client that corrects an out-of-band view and a server that permits
	// one will push it back and forth between them.
	if span := newBinBW * float64(newBinCount); span > 0 {
		half := uint64(math.Round(span / 2))
		lo := rx.MinFreq()
		if half > lo {
			lo = half
		}
		hi := lo
		if rx.MaxFreq() > half && rx.MaxFreq()-half > lo {
			hi = rx.MaxFreq() - half
		}
		if clamped := newFreq; clamped < lo || clamped > hi {
			if clamped < lo {
				clamped = lo
			} else {
				clamped = hi
			}
			log.Printf("Spectrum: centre %d Hz with a %.0f Hz span runs outside 0–%d Hz; using %d Hz",
				newFreq, span, rx.MaxFreq(), clamped)
			newFreq = clamped
		}
	}

	// ── Shared → private migration ───────────────────────────────────────────
	// If the session is currently on the shared channel and the new params are
	// NOT the defaults, we must give it a private radiod channel.
	if session.IsSharedSubscriber && !sm.isAtDefaultSpectrumParams(newFreq, newBinBW, newBinCount) {
		sm.mu.Lock()

		// Generate a fresh private SSRC.
		privateSSRC, err := allocateSSRC(func(candidate uint32) bool {
			_, inSession := sm.ssrcToSession[candidate]
			_, inShared := sm.ssrcToShared[candidate]
			return inSession || inShared
		})
		if err != nil {
			sm.mu.Unlock()
			return err
		}

		// Unsubscribe from the shared channel.
		oldSSRC := session.SSRC
		oldChannelName := session.ChannelName
		if sdc := sm.sharedDefaultChan; sdc != nil {
			sdc.mu.Lock()
			delete(sdc.subscribers, sessionID)
			remaining := len(sdc.subscribers)
			sdc.mu.Unlock()
			if sdc.active && remaining == 0 {
				sdc.active = false
				delete(sm.ssrcToShared, sdc.ssrc)
				sm.sharedDefaultChan = nil
				log.Printf("Shared default spectrum channel will be terminated (last subscriber zoomed away): %s (SSRC: 0x%08x)",
					sdc.channelName, sdc.ssrc)
				// Terminate outside the lock (below).
			}
		}

		// Create the private radiod channel.
		privateName := fmt.Sprintf("spectrum-%s", sessionID[:8])
		if err := sm.radiod.CreateSpectrumChannel(privateName, newFreq, newBinCount, newBinBW, privateSSRC, crossover); err != nil {
			sm.mu.Unlock()
			return fmt.Errorf("failed to create private spectrum channel during zoom: %w", err)
		}

		// Update session fields.
		//
		// The create command has just gone out and nothing has been heard back
		// about the new SSRC, so both halves of the sync check are reset here:
		// spectrumSentAt is stamped and the observation left at its zero value,
		// which reads as "radiod has not been heard from" rather than as the
		// previous channel's geometry.
		session.mu.Lock()
		session.SSRC = privateSSRC
		session.ChannelName = privateName
		session.IsSharedSubscriber = false
		session.Frequency = newFreq
		session.BinBandwidth = newBinBW
		session.BinCount = newBinCount
		session.LastActive = time.Now()
		session.radiodFrequency = 0
		session.radiodBinBandwidth = 0
		session.radiodBinCount = 0
		session.radiodSpectrumAt = time.Time{}
		session.spectrumSentAt = time.Now()
		if setCrossover {
			session.spectrumCrossover = crossover
			session.spectrumCrossoverSet = true
		}
		session.mu.Unlock()

		sm.ssrcToSession[privateSSRC] = session
		sm.mu.Unlock()

		// If we were the last shared subscriber, terminate the old shared channel now.
		if _, stillActive := sm.ssrcToShared[oldSSRC]; !stillActive {
			if err := sm.radiod.TerminateChannel(oldChannelName, oldSSRC); err != nil {
				log.Printf("Warning: failed to terminate shared spectrum channel %s after zoom: %v", oldChannelName, err)
			}
		}

		log.Printf("Spectrum session migrated to private channel: %s (SSRC: 0x%08x, freq: %d Hz, bins: %d, bw: %.1f Hz)",
			sessionID, privateSSRC, newFreq, newBinCount, newBinBW)
		return nil
	}

	// ── Normal update (already private, or still at defaults) ────────────────
	// Track if bin_count changed
	binCountChanged := false

	// Update session state
	session.mu.Lock()

	// The effective values rather than the raw parameters: each is already the
	// current one where the caller passed a zero, and a call that supplies only
	// a bin bandwidth can still have moved the centre — widening the span around
	// a low frequency is exactly when the clamp above has something to do.
	session.Frequency = newFreq
	session.BinBandwidth = newBinBW
	if newBinCount != session.BinCount {
		session.BinCount = newBinCount
		binCountChanged = true
	}
	if setCrossover {
		session.spectrumCrossover = crossover
		session.spectrumCrossoverSet = true
	}
	session.LastActive = time.Now()
	session.mu.Unlock()

	// Note: Spectrum sessions don't track bands because they only show
	// the waterfall center frequency, not actual tuned frequencies

	// Send update command to radiod
	// The radiod controller will calculate appropriate filter edges based on the new bandwidth
	// The bin bandwidth is still the raw one, so a call that did not change it
	// does not put it on the wire; the frequency always goes, because the clamp
	// can have changed it when the caller did not.
	session.noteSpectrumCommand()
	// A caller with no opinion restates what this session already asked for, rather
	// than radiod's default: a frequency-only sync must not move a channel off the
	// algorithm its zoom chose. Same for the migration create above, which happens
	// before this and reads the value the caller did supply.
	if !setCrossover {
		crossover = session.crossoverIntent()
	}
	if err := sm.radiod.UpdateSpectrumChannel(session.SSRC, newFreq, binBandwidth, session.BinCount, binCountChanged, crossover); err != nil {
		return fmt.Errorf("failed to update radiod spectrum channel: %w", err)
	}

	return nil
}

// ReturnToSharedChannel migrates a session that currently has a private spectrum
// channel back to the shared default channel (called when the user resets zoom).
// Must NOT be called with sm.mu held.
func (sm *SessionManager) ReturnToSharedChannel(sessionID string) error {
	session, ok := sm.GetSession(sessionID)
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}
	if !session.IsSpectrum {
		return fmt.Errorf("session %s is not a spectrum session", sessionID)
	}
	if session.IsSharedSubscriber {
		// Already on the shared channel — nothing to do.
		return nil
	}

	sm.mu.Lock()

	// Remember the private channel details so we can terminate it after releasing the lock.
	oldSSRC := session.SSRC
	oldChannelName := session.ChannelName

	// Remove from ssrcToSession (private channel).
	delete(sm.ssrcToSession, oldSSRC)

	// Subscribe to the shared channel (creates it on-demand if needed).
	if err := sm.subscribeToSharedChannel(session); err != nil {
		// Rollback: put the private SSRC back.
		sm.ssrcToSession[oldSSRC] = session
		sm.mu.Unlock()
		return fmt.Errorf("failed to subscribe to shared channel: %w", err)
	}

	// Reset session parameters to defaults.
	def := sm.config.Spectrum.Default
	session.mu.Lock()
	session.Frequency = def.CenterFrequency
	session.BinBandwidth = def.BinBandwidth
	session.BinCount = def.BinCount
	session.LastActive = time.Now()
	session.mu.Unlock()

	sdc := sm.sharedDefaultChan
	sm.mu.Unlock()

	// Terminate the old private radiod channel outside the lock.
	if err := sm.radiod.TerminateChannel(oldChannelName, oldSSRC); err != nil {
		log.Printf("Warning: failed to terminate private spectrum channel %s on reset: %v", oldChannelName, err)
	}

	log.Printf("Spectrum session returned to shared channel: %s (SSRC: 0x%08x, subscribers: %d)",
		sessionID, sdc.ssrc, len(sdc.subscribers))
	return nil
}

// UpdateSpectrumSessionByUserID finds and updates the spectrum session for a given userSessionID
// This is used by KiwiSDR protocol to sync waterfall with audio frequency
// Returns true if a spectrum session was found and updated, false otherwise
func (sm *SessionManager) UpdateSpectrumSessionByUserID(userSessionID string, frequency uint64, binBandwidth float64) bool {
	// Negative crossover: this path syncs the waterfall to the audio frequency and
	// has no view of its own, so it must not disturb which spectrum algorithm the
	// session's zoom put it on.
	return sm.UpdateSpectrumSessionByUserIDWithBinCount(userSessionID, frequency, binBandwidth, 0, crossoverUnchanged)
}

// UpdateSpectrumSessionByUserIDWithBinCount finds and updates the spectrum session for a given userSessionID
// with optional bin count adjustment (0 = don't change)
// This is used by KiwiSDR protocol to sync waterfall with audio frequency
// Returns true if a spectrum session was found and updated, false otherwise
func (sm *SessionManager) UpdateSpectrumSessionByUserIDWithBinCount(userSessionID string, frequency uint64, binBandwidth float64, binCount int, crossover float64) bool {
	if userSessionID == "" {
		return false
	}

	sm.mu.RLock()
	// Find the spectrum session for this userSessionID
	var spectrumSessionID string
	for _, session := range sm.sessions {
		// The primary spectrum only: a VFO's own tile is not the listener's
		// waterfall, and which of several a map walk found first would be luck.
		if session.UserSessionID == userSessionID && session.IsSpectrum && !session.IsSecondary {
			spectrumSessionID = session.ID
			break
		}
	}
	sm.mu.RUnlock()

	if spectrumSessionID == "" {
		return false
	}

	// Update the spectrum session
	var err error
	if crossover < 0 {
		err = sm.UpdateSpectrumSession(spectrumSessionID, frequency, binBandwidth, binCount)
	} else {
		err = sm.UpdateSpectrumSessionWithCrossover(spectrumSessionID, frequency, binBandwidth, binCount, crossover)
	}
	if err != nil {
		log.Printf("KiwiSDR: UpdateSpectrumSession failed: %v", err)
		return false
	}

	return true
}

// UpdateSession updates an existing session's frequency, mode, and/or bandwidth
// This reuses the existing channel instead of destroying and recreating it
// Parameters with value 0 (for numbers) or "" (for strings) mean "don't change"
func (sm *SessionManager) UpdateSession(sessionID string, frequency uint64, mode string, bandwidth int) error {
	session, ok := sm.GetSession(sessionID)
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}

	if session.IsSpectrum {
		return fmt.Errorf("cannot update spectrum session with UpdateSession, use UpdateSpectrumSession instead")
	}

	// Validate frequency if provided - must not be below the receiver's floor.
	// Only a floor here: the ceiling is enforced at the WebSocket layer, which is the
	// only place a frequency enters from outside.
	minFrequency := sm.config.Receiver.MinFreq()
	if frequency > 0 && frequency < minFrequency {
		return fmt.Errorf("invalid audio frequency %d Hz (must be >= %d Hz)", frequency, minFrequency)
	}

	// Update session state only for parameters that changed
	session.mu.Lock()
	oldFreq := session.Frequency
	oldMode := session.Mode
	oldBandwidth := session.Bandwidth

	if frequency > 0 {
		session.Frequency = frequency
	}
	if mode != "" {
		session.Mode = mode
	}
	if bandwidth > 0 {
		session.Bandwidth = bandwidth
	}
	session.LastActive = time.Now()

	// Get the actual values to send (use current if not changing)
	sendFreq := frequency
	if sendFreq == 0 {
		sendFreq = session.Frequency
	}
	sendMode := mode
	if sendMode != "" {
		// Translate mode for radiod (e.g., "fm" -> "pm")
		sendMode = translateModeForRadiod(sendMode)
	}
	sendBandwidth := bandwidth
	if sendBandwidth == 0 {
		sendBandwidth = session.Bandwidth
	}

	// Get current values after update for tracking
	currentFreq := session.Frequency
	currentMode := session.Mode
	session.mu.Unlock()

	// Track band change if frequency actually changed (compare old vs current, not parameter)
	if currentFreq != oldFreq {
		band := frequencyToBand(float64(currentFreq))
		if band != "" {
			// Track in per-session map
			session.bandsMu.Lock()
			if !session.VisitedBands[band] {
				session.VisitedBands[band] = true
			}
			session.bandsMu.Unlock()

			// Also track in UUID-level map (persists across audio/spectrum sessions)
			if session.UserSessionID != "" {
				sm.mu.Lock()
				if sm.userSessionBands[session.UserSessionID] == nil {
					sm.userSessionBands[session.UserSessionID] = make(map[string]bool)
				}
				if !sm.userSessionBands[session.UserSessionID][band] {
					sm.userSessionBands[session.UserSessionID][band] = true
				}
				sm.mu.Unlock()
			}
		}
	}

	// Track mode change if mode actually changed (compare old vs current, not parameter)
	// Don't track spectrum mode or invalid modes
	if currentMode != oldMode && currentMode != "spectrum" {
		// Track in per-session map
		session.modesMu.Lock()
		if !session.VisitedModes[currentMode] {
			session.VisitedModes[currentMode] = true
		}
		session.modesMu.Unlock()

		// Also track in UUID-level map (persists across audio/spectrum sessions)
		if session.UserSessionID != "" {
			sm.mu.Lock()
			if sm.userSessionModes[session.UserSessionID] == nil {
				sm.userSessionModes[session.UserSessionID] = make(map[string]bool)
			}
			if !sm.userSessionModes[session.UserSessionID][currentMode] {
				sm.userSessionModes[session.UserSessionID][currentMode] = true
			}
			sm.mu.Unlock()
		}
	}

	// Send update command to radiod with existing SSRC
	// Convert single bandwidth to low/high edges (50 Hz to bandwidth Hz for SSB)
	sendBandwidthFlag := sendBandwidth > 0
	if err := sm.radiod.UpdateChannel(session.SSRC, sendFreq, sendMode, 50, sendBandwidth, sendBandwidthFlag); err != nil {
		// Rollback on error
		session.mu.Lock()
		session.Frequency = oldFreq
		session.Mode = oldMode
		session.Bandwidth = oldBandwidth
		session.mu.Unlock()
		return fmt.Errorf("failed to update radiod channel: %w", err)
	}

	return nil
}

// Retune settling window.  See the retuneAt field on Session for what this is
// protecting against.
const (
	// retuneSettleTail is how long after radiod acknowledges a mode change the
	// window stays shut.  radiod sends its status response from the command
	// decode, before the demodulator thread has restarted and rebuilt the
	// filter, so the acknowledgement is the start of convergence rather than
	// the end of it.  A few block times covers the rebuild and the first
	// filter transient.
	retuneSettleTail = 200 * time.Millisecond

	// retuneSettleTimeout bounds the whole window.  If radiod never answers,
	// something is wrong with the status path and holding the audio shut adds
	// nothing -- there is no signal figure to gate on either, so a client with
	// the squelch on stays quiet regardless.
	retuneSettleTimeout = 600 * time.Millisecond
)

// beginRetune opens the settling window.  Called when a mode change is
// commanded, before the command goes out.
func (s *Session) beginRetune(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.retuneAt = now
	s.retuneSettledAt = time.Time{}
	// The gate's hang timer belongs to the channel that opened it.  Left alone,
	// up to 500 ms of the previous mode's hang carries over and holds the gate
	// open on the new one -- which is a squelch opening on a channel it has
	// never measured.
	s.AudioGateLastOpenAt = time.Time{}
}

// settleRetune advances the settling window with what this packet knows, and
// reports whether the session has settled.
//
// cs is the channel status as it stands, or nil if there is none.  observable
// says whether channel status is reachable for this session at all: when it is
// not, there is no way to see radiod answer, so the window is abandoned rather
// than waited out.  Silence a client could never explain is worse than a
// transient it can.
func (s *Session) settleRetune(cs *ChannelStatus, observable bool, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.retuneAt.IsZero() {
		return true
	}
	if !observable {
		s.retuneAt = time.Time{}
		s.retuneSettledAt = time.Time{}
		return true
	}
	// Already acknowledged; just waiting out the tail.
	if !s.retuneSettledAt.IsZero() {
		if now.Before(s.retuneSettledAt) {
			return false
		}
		s.retuneAt = time.Time{}
		s.retuneSettledAt = time.Time{}
		return true
	}
	// radiod answers every command it decodes with a status packet, so a status
	// stamped after the command is proof that the whole command -- preset,
	// filter edges and AGC alike -- has been applied.
	if cs != nil && cs.LastUpdate.After(s.retuneAt) {
		s.retuneSettledAt = now.Add(retuneSettleTail)
		return false
	}
	if now.Sub(s.retuneAt) >= retuneSettleTimeout {
		s.retuneAt = time.Time{}
		s.retuneSettledAt = time.Time{}
		return true
	}
	return false
}

// retuning reports whether the settling window is open, without advancing it.
// settleRetune is what moves the window along; this is for the readers that
// come after it in the same packet.
func (s *Session) retuning() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return !s.retuneAt.IsZero()
}

// UpdateSessionWithEdges updates an existing session's frequency, mode, and/or bandwidth edges
// This reuses the existing channel instead of destroying and recreating it
// Parameters with value 0 (for numbers) or "" (for strings) mean "don't change"
// sendBandwidth controls whether to send bandwidth parameters to radiod
func (sm *SessionManager) UpdateSessionWithEdges(sessionID string, frequency uint64, mode string, bandwidthLow, bandwidthHigh int, sendBandwidth bool) error {
	return sm.UpdateSessionChannel(sessionID, frequency, mode, bandwidthLow, bandwidthHigh, sendBandwidth, nil)
}

// UpdateSessionChannel is UpdateSessionWithEdges plus the AGC parameters, all of
// it reaching radiod as a single command.
//
// Everything a mode change touches has to travel together.  radiod's preset
// reload resets the filter edges and the AGC, and its per-channel command queue
// holds one entry and silently drops anything that arrives while that entry is
// still pending -- so a follow-up command is not merely late, it may never be
// applied at all.  buildUpdateCommand carries the detail; the rule here is that
// a caller changing the mode must pass the bandwidth and AGC it wants with it
// rather than sending them afterwards.
//
// agc == nil leaves the AGC to the preset.
func (sm *SessionManager) UpdateSessionChannel(sessionID string, frequency uint64, mode string, bandwidthLow, bandwidthHigh int, sendBandwidth bool, agc *AGCParams) error {
	session, ok := sm.GetSession(sessionID)
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}

	if session.IsSpectrum {
		return fmt.Errorf("cannot update spectrum session with UpdateSessionChannel, use UpdateSpectrumSession instead")
	}

	// Validate frequency if provided - must not be below the receiver's floor.
	// Only a floor here: the ceiling is enforced at the WebSocket layer, which is the
	// only place a frequency enters from outside.
	minFrequency := sm.config.Receiver.MinFreq()
	if frequency > 0 && frequency < minFrequency {
		return fmt.Errorf("invalid audio frequency %d Hz (must be >= %d Hz)", frequency, minFrequency)
	}

	// Refuse IQ inside a blocked range, before anything is changed.
	//
	// Judged on the requested pair rather than the current one, because both
	// directions have to be caught: switching to IQ while parked on a blocked
	// range, and tuning into one while already in IQ.  A zero frequency or an
	// empty mode means "unchanged", so the session's own value stands in.
	session.mu.RLock()
	wantFreq, wantMode := session.Frequency, session.Mode
	session.mu.RUnlock()
	if frequency > 0 {
		wantFreq = frequency
	}
	if mode != "" {
		wantMode = mode
	}
	if isIQModeName(wantMode) && sm.audioBlockedFor(wantFreq, session.ClientIP, session.BypassPassword) {
		return fmt.Errorf("mode '%s' is not available on this frequency", wantMode)
	}

	// Update session state only for parameters that changed
	session.mu.Lock()
	oldFreq := session.Frequency
	oldMode := session.Mode
	oldBandwidthLow := session.BandwidthLow
	oldBandwidthHigh := session.BandwidthHigh
	oldSampleRate := session.SampleRate

	if frequency > 0 {
		session.Frequency = frequency
	}
	if mode != "" {
		session.Mode = mode
		// Update sample rate when mode changes
		session.SampleRate = sm.config.Audio.GetSampleRateForMode(mode)
		// Update channels when mode changes (IQ modes=stereo, others=mono)
		if mode == "iq" || mode == "iq48" || mode == "iq96" || mode == "iq192" || mode == "iq384" {
			session.Channels = 2
		} else {
			session.Channels = 1
		}
	}
	if sendBandwidth {
		session.BandwidthLow = bandwidthLow
		session.BandwidthHigh = bandwidthHigh
	}
	session.LastActive = time.Now()

	// Get the actual values to send (use current if not changing)
	sendFreq := frequency
	if sendFreq == 0 {
		sendFreq = session.Frequency
	}
	sendMode := mode
	if sendMode != "" {
		// Translate mode for radiod (e.g., "fm" -> "pm")
		sendMode = translateModeForRadiod(sendMode)
	}

	// Get current values after update for tracking
	currentFreq := session.Frequency
	currentMode := session.Mode
	session.mu.Unlock()

	// Track band change if frequency actually changed (compare old vs current, not parameter)
	if currentFreq != oldFreq {
		band := frequencyToBand(float64(currentFreq))
		if band != "" {
			// Track in per-session map
			session.bandsMu.Lock()
			if !session.VisitedBands[band] {
				session.VisitedBands[band] = true
			}
			session.bandsMu.Unlock()

			// Also track in UUID-level map (persists across audio/spectrum sessions)
			if session.UserSessionID != "" {
				sm.mu.Lock()
				if sm.userSessionBands[session.UserSessionID] == nil {
					sm.userSessionBands[session.UserSessionID] = make(map[string]bool)
				}
				if !sm.userSessionBands[session.UserSessionID][band] {
					sm.userSessionBands[session.UserSessionID][band] = true
				}
				sm.mu.Unlock()
			}
		}
	}

	// Track mode change if mode actually changed (compare old vs current, not parameter)
	// Don't track spectrum mode or invalid modes
	if currentMode != oldMode && currentMode != "spectrum" {
		// Track in per-session map
		session.modesMu.Lock()
		if !session.VisitedModes[currentMode] {
			session.VisitedModes[currentMode] = true
		}
		session.modesMu.Unlock()

		// Also track in UUID-level map (persists across audio/spectrum sessions)
		if session.UserSessionID != "" {
			sm.mu.Lock()
			if sm.userSessionModes[session.UserSessionID] == nil {
				sm.userSessionModes[session.UserSessionID] = make(map[string]bool)
			}
			if !sm.userSessionModes[session.UserSessionID][currentMode] {
				sm.userSessionModes[session.UserSessionID][currentMode] = true
			}
			sm.mu.Unlock()
		}
	}

	// A mode change is the one update that leaves the channel misdescribing
	// itself for a while, so it opens the settling window before the command
	// goes out rather than after: audio produced from here on is the old
	// channel's until radiod says otherwise.  Frequency and bandwidth changes
	// take effect within a block and need no such treatment.
	modeChanged := currentMode != oldMode

	// Crossing the edge of a blocked range needs the same window, for the same
	// reason: radiod takes a block or two to move, so the audio produced from
	// here on is still the old frequency's.  Leaving a blocked range is the
	// direction that matters -- without this, those blocks would be served from
	// inside the range that was just closed.  Entering one is covered already,
	// since routeAudio substitutes from the moment Frequency changes, but the
	// window costs nothing there and keeps the two directions symmetrical.
	//
	// Inert unless a range is actually blocked and this listener is subject to
	// it: blockedRangeAt answers false for both frequencies otherwise.
	blockChanged := false
	if !session.blockExempt && currentFreq != oldFreq {
		_, wasBlocked := blockedRangeAt(oldFreq)
		_, nowBlocked := blockedRangeAt(currentFreq)
		blockChanged = wasBlocked != nowBlocked
	}

	if modeChanged || blockChanged {
		session.beginRetune(time.Now())
	}

	// Send update command to radiod with existing SSRC.  Mode, edges and AGC go
	// as one command -- see UpdateSessionChannel.
	if err := sm.radiod.UpdateChannelWithAGC(session.SSRC, sendFreq, sendMode, bandwidthLow, bandwidthHigh, sendBandwidth, agc); err != nil {
		// Rollback on error
		session.mu.Lock()
		session.Frequency = oldFreq
		session.Mode = oldMode
		session.BandwidthLow = oldBandwidthLow
		session.BandwidthHigh = oldBandwidthHigh
		session.SampleRate = oldSampleRate
		session.retuneAt = time.Time{}
		session.retuneSettledAt = time.Time{}
		session.mu.Unlock()
		return fmt.Errorf("failed to update radiod channel: %w", err)
	}

	// Every audio retune, from every client, comes through here, so this is
	// the one place a follower has to be told.
	if currentFreq != oldFreq {
		session.mu.RLock()
		follower := session.retuneFollower
		session.mu.RUnlock()
		if follower != nil {
			notifyRetuneFollower(follower, currentFreq)
		}
	}

	return nil
}

// notifyRetuneFollower calls the follower on the retuning goroutine -- a
// listener's socket loop -- so whatever the follower does wrong must end here
// rather than take that goroutine, or the server, with it.
func notifyRetuneFollower(follower retuneFollower, frequency uint64) {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("Retune follower panicked (recovered): %v\n%s", r, debug.Stack())
		}
	}()
	follower.followRetune(frequency)
}

// retuneFollower tracks a session's dial frequency. followRetune is called
// after each retune that moves the session, from whichever goroutine made it,
// so it must not block.
type retuneFollower interface {
	followRetune(frequency uint64)
}

// setRetuneFollower installs f to be told of this session's retunes, replacing
// any other, and returns the generation to clear it by.
func (s *Session) setRetuneFollower(f retuneFollower) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.retuneFollowerGen++
	s.retuneFollower = f
	return s.retuneFollowerGen
}

// clearRetuneFollower removes the follower installed as generation gen, if it
// is still the one installed. A follower that has since been replaced is left
// alone.
func (s *Session) clearRetuneFollower(gen uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if gen != 0 && s.retuneFollowerGen == gen {
		s.retuneFollower = nil
	}
}

// UpdateAGC updates AGC parameters for an existing session.
// Only non-nil fields in params are sent to radiod; nil fields leave the current value unchanged.
func (sm *SessionManager) UpdateAGC(sessionID string, params AGCParams) error {
	session, ok := sm.GetSession(sessionID)
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}

	if session.IsSpectrum {
		return fmt.Errorf("cannot update AGC on spectrum session")
	}

	// Update last active time
	session.mu.Lock()
	session.LastActive = time.Now()
	session.mu.Unlock()

	// Send AGC update command to radiod
	if err := sm.radiod.SetAGC(session.SSRC, params); err != nil {
		return fmt.Errorf("failed to update radiod AGC: %w", err)
	}

	return nil
}

// UpdateSquelch updates only the squelch thresholds for an existing session
// squelchOpen and squelchClose are in dB SNR
func (sm *SessionManager) UpdateSquelch(sessionID string, squelchOpen, squelchClose float32) error {
	session, ok := sm.GetSession(sessionID)
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}

	if session.IsSpectrum {
		return fmt.Errorf("cannot update squelch on spectrum session")
	}

	// FM/NFM squelch is managed by radiod presets; suppress all squelch commands
	// for these modes until the feature is ready.  Flip fmSquelchEnabled (top of
	// this file) to true to re-enable.
	if !fmSquelchEnabled && (session.Mode == "fm" || session.Mode == "nfm") {
		return nil
	}

	// Update last active time
	session.mu.Lock()
	session.LastActive = time.Now()
	session.mu.Unlock()

	// Send squelch update command to radiod
	if err := sm.radiod.UpdateSquelch(session.SSRC, squelchOpen, squelchClose); err != nil {
		return fmt.Errorf("failed to update radiod squelch: %w", err)
	}

	return nil
}

// GetSession retrieves a session by ID
func (sm *SessionManager) GetSession(sessionID string) (*Session, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	session, ok := sm.sessions[sessionID]
	return session, ok
}

// TouchSession updates the last active time for a session
func (sm *SessionManager) TouchSession(sessionID string) {
	if session, ok := sm.GetSession(sessionID); ok {
		session.mu.Lock()
		session.LastActive = time.Now()
		session.mu.Unlock()
	}
}

// DestroySession removes a session and cleans up its resources
func (sm *SessionManager) DestroySession(sessionID string) error {
	sm.mu.Lock()
	session, ok := sm.sessions[sessionID]
	if !ok {
		sm.mu.Unlock()
		// Silent until now, and every caller discards the error: a teardown that
		// lands here sends no terminate at all.
		log.Printf("Teardown %s: session not found, nothing terminated", sessionID)
		return fmt.Errorf("session not found: %s", sessionID)
	}

	// Record session end for rolling 24-hour per-IP time tracking.
	// Called here (before any cleanup) so the elapsed time is always committed
	// regardless of how the session ends (timeout, kick, normal disconnect).
	// Keyed by (ip, uuid): the UUID clock stops only when its last connection closes.
	if session.ClientIP != "" && session.UserSessionID != "" {
		sm.dailyTracker.RecordSessionEnd(session.ClientIP, session.UserSessionID)
	}

	// Track if this UUID is being completely removed (for activity logging)
	// Check this BEFORE removing the session from the map
	uuidCompletelyGone := false
	if session.UserSessionID != "" {
		if count, exists := sm.userSessionUUIDs[session.UserSessionID]; exists {
			if count <= 1 {
				// This is the last session for this UUID
				uuidCompletelyGone = true
			}
		}
	}

	// Log session activity BEFORE removing from map and BEFORE cleanup
	// Only log if the UUID is completely gone (all sessions for this UUID destroyed)
	if sm.activityLogger != nil && uuidCompletelyGone {
		// Get copies of the UUID-level bands/modes maps BEFORE cleanup
		// We must do this while holding the lock to ensure data consistency
		var bandsCopy, modesCopy map[string]bool
		if bandsMap, exists := sm.userSessionBands[session.UserSessionID]; exists {
			bandsCopy = make(map[string]bool, len(bandsMap))
			for k, v := range bandsMap {
				bandsCopy[k] = v
			}
		} else {
			bandsCopy = make(map[string]bool)
		}

		if modesMap, exists := sm.userSessionModes[session.UserSessionID]; exists {
			modesCopy = make(map[string]bool, len(modesMap))
			for k, v := range modesMap {
				modesCopy[k] = v
			}
		} else {
			modesCopy = make(map[string]bool)
		}

		// Unlock before calling activity logger to avoid deadlock (it needs to read sessions)
		sm.mu.Unlock()
		if err := sm.activityLogger.LogSessionDestroyedWithData(session.UserSessionID, bandsCopy, modesCopy); err != nil {
			log.Printf("Warning: failed to log session destruction: %v", err)
		}
		// Re-lock to continue with cleanup
		sm.mu.Lock()
		// Re-check that session still exists (in case something changed while unlocked)
		session, ok = sm.sessions[sessionID]
		if !ok {
			sm.mu.Unlock()
			log.Printf("Teardown %s: session vanished while the activity log was written, nothing terminated", sessionID)
			return fmt.Errorf("session was removed while logging activity")
		}
	}

	// Now remove the session from the map
	delete(sm.sessions, sessionID)
	// Shared subscribers are not in ssrcToSession; only remove private sessions.
	if !session.IsSharedSubscriber {
		delete(sm.ssrcToSession, session.SSRC)
	}
	// If this was a shared subscriber, remove it from the shared channel's subscriber map.
	// If it was the last subscriber, tear down the shared radiod channel.
	if session.IsSharedSubscriber {
		if sdc := sm.sharedDefaultChan; sdc != nil {
			sdc.mu.Lock()
			delete(sdc.subscribers, sessionID)
			remaining := len(sdc.subscribers)
			sdc.mu.Unlock()
			if sdc.active && remaining == 0 {
				// Last subscriber gone — mark inactive and schedule termination.
				// We capture the channel details before releasing sm.mu so the
				// TerminateChannel call (below, outside sm.mu) uses the right values.
				sdc.active = false
				delete(sm.ssrcToShared, sdc.ssrc)
				sm.sharedDefaultChan = nil
				log.Printf("Shared default spectrum channel will be terminated (last subscriber left): %s (SSRC: 0x%08x)",
					sdc.channelName, sdc.ssrc)
			}
		}
	}

	// Update UUID tracking
	if session.UserSessionID != "" {
		if count, exists := sm.userSessionUUIDs[session.UserSessionID]; exists {
			if count <= 1 {
				delete(sm.userSessionUUIDs, session.UserSessionID)
				// Clean up UUID-level bands/modes maps when UUID is completely gone
				delete(sm.userSessionBands, session.UserSessionID)
				delete(sm.userSessionModes, session.UserSessionID)
				// Clean up audio-last-seen tracker when UUID is fully gone
				delete(sm.uuidAudioLastSeen, session.UserSessionID)
			} else {
				sm.userSessionUUIDs[session.UserSessionID]--
			}
		}

		// Remove from audio/spectrum session tracking.  A secondary spectrum
		// is checked first: it is both IsSpectrum and IsSecondary, and belongs
		// in neither the audio secondaries nor the primary spectrum map.
		if session.IsSecondary && session.IsSpectrum {
			if byVFO := sm.uuidSecondarySpectra[session.UserSessionID]; byVFO[session.VFO] == sessionID {
				delete(byVFO, session.VFO)
				if len(byVFO) == 0 {
					delete(sm.uuidSecondarySpectra, session.UserSessionID)
					delete(sm.spectrumOrphanSince, session.UserSessionID)
				}
			}
		} else if session.IsSecondary {
			if byVFO := sm.uuidSecondaryAudio[session.UserSessionID]; byVFO[session.VFO] == sessionID {
				delete(byVFO, session.VFO)
				if len(byVFO) == 0 {
					delete(sm.uuidSecondaryAudio, session.UserSessionID)
					delete(sm.secondaryOrphanSince, session.UserSessionID)
				}
			}
		} else if session.IsSpectrum {
			if sm.uuidSpectrumSessions[session.UserSessionID] == sessionID {
				delete(sm.uuidSpectrumSessions, session.UserSessionID)
			}
		} else {
			if sm.uuidAudioSessions[session.UserSessionID] == sessionID {
				delete(sm.uuidAudioSessions, session.UserSessionID)
				// Record when audio last closed so cleanupSpectrumOnlySessions can
				// evict the UUID if it remains spectrum-only for too long.
				sm.uuidAudioLastSeen[session.UserSessionID] = time.Now()
			}
		}
	}

	// Clean up IP to UUID mapping if this was the last session for this UUID from this IP
	if session.ClientIP != "" && session.UserSessionID != "" {
		// Check if there are any other sessions with this UUID from this IP
		hasOtherSessions := false
		for _, s := range sm.sessions {
			if s.ClientIP == session.ClientIP && s.UserSessionID == session.UserSessionID && s.ID != sessionID {
				hasOtherSessions = true
				break
			}
		}

		// If no other sessions with this UUID from this IP, remove the UUID from the IP's set
		if !hasOtherSessions {
			if uuidSet, exists := sm.ipToUUIDs[session.ClientIP]; exists {
				delete(uuidSet, session.UserSessionID)
				// If this was the last UUID for this IP, remove the IP entry
				if len(uuidSet) == 0 {
					delete(sm.ipToUUIDs, session.ClientIP)
				}
			}
		}
	}

	sm.mu.Unlock()

	// Fire session disconnect notification for real user sessions (skip internal/background).
	// A secondary closing is not the user leaving, any more than its opening was
	// them arriving.
	if session.ClientIP != "" && !session.IsBackground && !session.IsSecondary {
		sm.fireSessionEvent(UserSessionEvent{
			Action:        UserSessionDisconnected,
			ClientIP:      session.ClientIP,
			Country:       session.Country,
			CountryCode:   session.CountryCode,
			UserAgent:     session.UserAgent,
			UserSessionID: session.UserSessionID,
			Frequency:     session.Frequency,
			Mode:          session.Mode,
			Time:          time.Now(),
			Bypassed:      sm.config.Server.IsIPTimeoutBypassed(session.ClientIP, session.BypassPassword),
			RegularUsers:  sm.GetNonBypassedUserCount(),
			MaxSessions:   sm.config.Server.MaxSessions,
			BypassedUsers: sm.GetBypassedUserCount(),
		})
	}

	// Close WebSocket connection if present (forces immediate disconnect)
	if session.WSConn != nil {
		if wsConn, ok := session.WSConn.(interface{ close() error }); ok {
			if err := wsConn.close(); err != nil {
				log.Printf("Warning: failed to close WebSocket for session %s: %v", sessionID, err)
			}
		}
	}

	// Signal session is done
	if session.Done != nil {
		close(session.Done)
	}

	// Terminate the radiod channel by expiring its LIFETIME, which stops the
	// demod thread on radiod's next pass and prevents orphaned channels.
	// For shared subscribers we only terminate when the last subscriber has left
	// (detected above in the shared-channel cleanup block — sharedDefaultChan is nil
	// and active is false when we reach here in that case).
	if !session.IsSharedSubscriber {
		// Private channel — always terminate.
		if err := sm.radiod.TerminateChannel(session.ChannelName, session.SSRC); err != nil {
			log.Printf("Warning: failed to terminate private spectrum channel %s: %v", session.ChannelName, err)
		}
	} else {
		// Shared subscriber — only terminate if we just cleared the last subscriber
		// (sharedDefaultChan was set to nil above in that case).
		// We detect this by checking whether the SSRC is still in ssrcToShared.
		sm.mu.RLock()
		_, stillActive := sm.ssrcToShared[session.SSRC]
		sm.mu.RUnlock()
		if !stillActive {
			// We were the last subscriber; terminate the shared radiod channel.
			log.Printf("Teardown %s: terminating shared channel %s (SSRC 0x%08x), last subscriber gone",
				sessionID, session.ChannelName, session.SSRC)
			if err := sm.radiod.TerminateChannel(session.ChannelName, session.SSRC); err != nil {
				log.Printf("Warning: failed to terminate shared spectrum channel %s: %v", session.ChannelName, err)
			}
		} else {
			log.Printf("Teardown %s: leaving shared channel %s (SSRC 0x%08x) up, other subscribers remain",
				sessionID, session.ChannelName, session.SSRC)
		}
	}

	// Close DSP insert if active (must happen before AudioChan is closed so the
	// send/recv goroutines can exit cleanly without racing on the channel).
	session.dspInsertMu.Lock()
	if session.dspInsert != nil {
		session.dspInsert.Close()
		session.dspInsert = nil
	}
	session.dspInsertMu.Unlock()

	// Deliberately do NOT close AudioChan/SpectrumChan.
	//
	// In relation to a "panic: send on closed channel" observed once on
	// 2026-07-21 at audio.go routeAudio(), during teardown of two sessions.
	//
	// The senders (routeAudio in audio.go, routeSpectrumToSession in
	// user_spectrum.go) are long-lived shared goroutines that outlive every
	// session, so they cannot close these channels themselves and cannot be
	// synchronised against. They guard the send with a select on Done, but
	// select picks at random among ready cases and a send on a closed channel
	// counts as ready — so a packet in flight for a just-destroyed session
	// panicked instead of taking the guard. The race window is narrow (the
	// session is removed from ssrcToSession above, long before this point),
	// which is why it took hundreds of hours to surface.
	//
	// Done (closed above) is the shutdown signal, and every reader of these
	// channels already selects on it and does the same thing there as it did
	// on the closed-channel !ok branch, so nothing depends on the close. The
	// channels are garbage collected along with the session.
	//
	// NOT FIXED HERE — the same pattern still exists at these sites, which close
	// a SpectrumChan belonging to a session they registered directly into
	// ssrcToSession, so user_spectrum.go routeSpectrumToSession() sends into them
	// too:
	//
	//	noise_floor.go        close(nfm.wideBandSpectrum.SpectrumChan)
	//	noise_floor.go        close(bandSpectrum.SpectrumChan)  (per-band loop)
	//	frequency_reference.go  close(frm.refSpectrum.SpectrumChan)
	//
	// Those are worse than the case fixed here: their sessions leave Done nil, so
	// the sender's `case <-session.Done` is a nil channel that can never become
	// ready and provides no protection at all. The recover() wrapped around each
	// close guards the closer against a double-close; it does nothing for the
	// sending goroutine, which panics in its own stack. They fire on noise-floor /
	// frequency-reference monitor stop and restart rather than on session churn,
	// so the exposure is much less frequent. Fix is the same: drop the close and
	// let the monitor's own shutdown signal stop its reader.
	//
	// Previous code, retained in case this needs to be reverted:
	//
	//	if session.IsSpectrum {
	//		// Spectrum sessions use SpectrumChan
	//		if session.SpectrumChan != nil {
	//			close(session.SpectrumChan)
	//		}
	//	} else {
	//		// Audio sessions use AudioChan
	//		if session.AudioChan != nil {
	//			close(session.AudioChan)
	//		}
	//	}

	userID := session.UserSessionID
	if len(userID) > 8 {
		userID = userID[:8]
	}
	channelKind := "private"
	if session.IsSharedSubscriber {
		channelKind = "shared"
	}
	log.Printf("Session destroyed: %s (channel: %s [%s], SSRC: 0x%08x, user: %s)",
		sessionID, session.ChannelName, channelKind, session.SSRC, userID)

	return nil
}

// cleanupLoop periodically checks for and removes inactive sessions, expired kicked UUIDs, and orphaned User-Agent entries
func (sm *SessionManager) cleanupLoop() {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()

	for range ticker.C {
		sm.cleanupInactiveSessions()
		sm.reapOrphanedSecondaries()
		sm.reapOrphanedSecondarySpectra()
		sm.cleanupSpectrumOnlySessions()
		sm.cleanupExpiredKickedUUIDs()
		sm.cleanupOrphanedUserAgents()
	}
}

// cleanupSpectrumOnlySessions kicks non-bypassed UUIDs that have a spectrum
// session but no audio session, and have had no audio session for longer than
// the configured spectrum_only_timeout. The timer starts either when the UUID
// first connects without audio, or when its audio session closes. This frees
// slots consumed by users who are only watching the waterfall (or DX cluster)
// without actually listening.
// Bypassed IPs and bypass-password sessions are never evicted.
// A configured value of 0 disables the feature entirely.
func (sm *SessionManager) cleanupSpectrumOnlySessions() {
	// Determine the effective timeout from config.
	// 0 means disabled; fall back to 60 s when the field is absent/zero.
	cfgSecs := sm.config.Server.SpectrumOnlyTimeout
	if cfgSecs == 0 {
		return // feature disabled
	}
	spectrumOnlyTimeout := time.Duration(cfgSecs) * time.Second

	now := time.Now()
	var toKick []string // UUIDs to kick

	sm.mu.RLock()
	for uuid, specSessionID := range sm.uuidSpectrumSessions {
		// Skip if this UUID also has an active audio session
		if _, hasAudio := sm.uuidAudioSessions[uuid]; hasAudio {
			continue
		}

		// Skip if we have no record of when audio last closed (shouldn't happen,
		// but be safe — the timer is set on spectrum-only connect or audio close).
		audioLastSeen, hasRecord := sm.uuidAudioLastSeen[uuid]
		if !hasRecord {
			continue
		}

		specSession, ok := sm.sessions[specSessionID]
		if !ok {
			continue
		}
		specSession.mu.RLock()
		clientIP := specSession.ClientIP
		bypassPassword := specSession.BypassPassword
		specSession.mu.RUnlock()

		// Non-bypassed users only — operator IPs and bypass-password sessions
		// are never subject to the spectrum-only eviction.
		if sm.config.Server.IsIPTimeoutBypassed(clientIP, bypassPassword) {
			continue
		}

		if now.Sub(audioLastSeen) > spectrumOnlyTimeout {
			toKick = append(toKick, uuid)
		}
	}
	sm.mu.RUnlock()

	for _, uuid := range toKick {
		log.Printf("Kicking spectrum-only user %s (no audio session for >%v)", uuid, spectrumOnlyTimeout)
		if sm.prometheusMetrics != nil {
			sm.prometheusMetrics.RecordIdleTimeoutKick("spectrum-only")
		}
		if _, err := sm.KickUserBySessionID(uuid); err != nil {
			log.Printf("Error kicking spectrum-only user %s: %v", uuid, err)
		}
		// Also immediately close any open DX cluster WebSocket connection for this UUID,
		// rather than leaving it open until the user reloads the page.
		if sm.dxClusterWsHandler != nil {
			if dxHandler, ok := sm.dxClusterWsHandler.(interface {
				KickConnectionsByUUID(string) int
			}); ok {
				dxHandler.KickConnectionsByUUID(uuid)
			}
		}
	}
}

// maxSessionTimeLoop checks every second for sessions that have exceeded max_session_time
func (sm *SessionManager) maxSessionTimeLoop() {
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	for range ticker.C {
		sm.enforceMaxSessionTime()
	}
}

// enforceMaxSessionTime kicks users whose sessions have exceeded max_session_time
func (sm *SessionManager) enforceMaxSessionTime() {
	if sm.maxSessionTime == 0 {
		return // No limit configured
	}

	now := time.Now()
	var toKick []string // UUIDs to kick

	sm.mu.RLock()
	// Check each UUID's first seen time
	for userSessionID, firstSeen := range sm.userSessionFirst {
		// Skip if already kicked
		if _, kicked := sm.kickedUUIDs[userSessionID]; kicked {
			continue
		}

		// Check if any session with this UUID has a bypassed IP or password
		bypassed := false
		for _, session := range sm.sessions {
			if session.UserSessionID == userSessionID {
				if sm.config.Server.IsIPTimeoutBypassed(session.ClientIP, session.BypassPassword) {
					bypassed = true
					break
				}
			}
		}
		if bypassed {
			continue
		}

		sessionAge := now.Sub(firstSeen)
		if sessionAge > sm.maxSessionTime {
			toKick = append(toKick, userSessionID)
		}
	}
	sm.mu.RUnlock()

	// Kick users that exceeded the time limit
	for _, userSessionID := range toKick {
		// Get the first seen time again (safely) for logging
		sm.mu.RLock()
		firstSeen := sm.userSessionFirst[userSessionID]
		sm.mu.RUnlock()

		log.Printf("Session time limit exceeded for user %s (age: %v, limit: %v) - kicking",
			userSessionID, now.Sub(firstSeen), sm.maxSessionTime)

		if _, err := sm.KickUserBySessionID(userSessionID); err != nil {
			log.Printf("Error kicking user %s for time limit: %v", userSessionID, err)
		}

		// Remove from userSessionFirst to prevent repeated kicks
		sm.mu.Lock()
		delete(sm.userSessionFirst, userSessionID)
		sm.mu.Unlock()
	}
}

// dailyTimeLoop checks every 30 seconds for IPs that have exceeded their rolling
// 24-hour time budget and kicks all active sessions from those IPs.
func (sm *SessionManager) dailyTimeLoop() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		sm.enforceDailyTimeLimit()
	}
}

// enforceDailyTimeLimit kicks all sessions from IPs that have exceeded the
// configured max_daily_time_per_ip rolling 24-hour budget.
// Bypassed IPs (timeout_bypass_ips or bypass_password) are always skipped.
func (sm *SessionManager) enforceDailyTimeLimit() {
	limit := sm.config.Server.MaxDailyTimePerIP
	if limit <= 0 {
		return
	}

	// Get all IPs that have any tracked activity (completed or live).
	candidates := sm.dailyTracker.AllIPs()

	for _, ip := range candidates {
		// Skip bypassed IPs — they are exempt from all time limits.
		if sm.config.Server.IsIPTimeoutBypassed(ip) {
			continue
		}

		if !sm.dailyTracker.IsLimitExceeded(ip, limit) {
			continue
		}

		// Collect all UUIDs currently active from this IP.
		sm.mu.RLock()
		var uuidsToKick []string
		seen := make(map[string]bool)
		for _, session := range sm.sessions {
			if session.ClientIP == ip && session.UserSessionID != "" && !seen[session.UserSessionID] {
				seen[session.UserSessionID] = true
				uuidsToKick = append(uuidsToKick, session.UserSessionID)
			}
		}
		sm.mu.RUnlock()

		for _, userSessionID := range uuidsToKick {
			log.Printf("Daily time limit exceeded for IP %s (limit: %ds per 24h) - kicking user %s",
				ip, limit, userSessionID)
			if _, err := sm.KickUserBySessionID(userSessionID); err != nil {
				log.Printf("Error kicking user %s for daily time limit: %v", userSessionID, err)
			}
		}
	}
}

// cleanupExpiredKickedUUIDs removes expired entries from the kicked UUIDs list
func (sm *SessionManager) cleanupExpiredKickedUUIDs() {
	now := time.Now()
	var toRemove []string

	sm.mu.RLock()
	for uuid, expiry := range sm.kickedUUIDs {
		if now.After(expiry) {
			toRemove = append(toRemove, uuid)
		}
	}
	sm.mu.RUnlock()

	if len(toRemove) > 0 {
		sm.mu.Lock()
		for _, uuid := range toRemove {
			delete(sm.kickedUUIDs, uuid)
			delete(sm.kickedUUIDLastLogged, uuid)
		}
		sm.mu.Unlock()
		log.Printf("Cleaned up %d expired kicked UUID(s)", len(toRemove))
	}
}

// cleanupOrphanedUserAgents removes User-Agent entries for UUIDs that haven't had an active session for 5 minutes.
// It also removes rDNS cache entries for IPs that no longer have any active sessions.
func (sm *SessionManager) cleanupOrphanedUserAgents() {
	const orphanTimeout = 5 * time.Minute
	now := time.Now()

	sm.mu.Lock()
	defer sm.mu.Unlock()

	// Build set of UUIDs and active client IPs with active sessions
	activeUUIDs := make(map[string]bool)
	activeIPs := make(map[string]bool)
	for _, session := range sm.sessions {
		if session.UserSessionID != "" {
			activeUUIDs[session.UserSessionID] = true
			// Update last seen time for active sessions
			sm.userAgentLastSeen[session.UserSessionID] = now
		}
		if session.ClientIP != "" {
			activeIPs[session.ClientIP] = true
		}
	}

	// Find orphaned User-Agent entries (no active session and last seen > 5 minutes ago)
	var toRemove []string
	for uuid := range sm.userAgents {
		if !activeUUIDs[uuid] {
			// No active session for this UUID
			lastSeen, exists := sm.userAgentLastSeen[uuid]
			if !exists || now.Sub(lastSeen) > orphanTimeout {
				toRemove = append(toRemove, uuid)
			}
		}
	}

	// Remove orphaned User-Agent entries
	if len(toRemove) > 0 {
		for _, uuid := range toRemove {
			delete(sm.userAgents, uuid)
			delete(sm.userAgentLastSeen, uuid)
			delete(sm.uuidToIP, uuid)
		}
	}
	for uuid := range sm.humanAdmitted {
		if _, known := sm.userAgents[uuid]; !known {
			delete(sm.humanAdmitted, uuid)
		}
	}

	// Remove rDNS cache entries for IPs with no active sessions.
	// Use a separate write lock so we don't hold both sm.mu and rdnsMu simultaneously.
	sm.mu.Unlock()
	sm.rdnsMu.Lock()
	for ip := range sm.rdnsCache {
		if !activeIPs[ip] {
			delete(sm.rdnsCache, ip)
			delete(sm.rdnsResolved, ip)
		}
	}
	sm.rdnsMu.Unlock()
	sm.mu.Lock() // re-acquire so the deferred Unlock() is balanced
}

// cleanupInactiveSessions removes sessions that have exceeded the timeout
// Uses kick logic to prevent reconnection
func (sm *SessionManager) cleanupInactiveSessions() {
	if sm.timeout == 0 {
		return // No timeout configured
	}

	now := time.Now()
	var toKick []string // UUIDs to kick

	sm.mu.RLock()
	// Track which UUIDs have inactive sessions and their types
	inactiveUUIDs := make(map[string]bool)
	bypassedUUIDs := make(map[string]bool)
	uuidSessionTypes := make(map[string]map[string]bool) // UUID -> set of session types (audio/spectrum)

	for _, session := range sm.sessions {
		// Secondaries are never pinged -- the client keeps its primary and its
		// spectrum alive and nothing else -- so one would always look idle, and
		// an idle session here kicks its whole UUID.  Their lifetime is the
		// primary's instead: reapOrphanedSecondaries.
		if session.IsSecondary {
			continue
		}
		session.mu.RLock()
		inactive := now.Sub(session.LastActive)
		userSessionID := session.UserSessionID
		clientIP := session.ClientIP
		bypassPassword := session.BypassPassword
		isSpectrum := session.IsSpectrum
		mode := session.Mode
		session.mu.RUnlock()

		if userSessionID != "" {
			// Check if this session's IP or password is bypassed
			if sm.config.Server.IsIPTimeoutBypassed(clientIP, bypassPassword) {
				bypassedUUIDs[userSessionID] = true
			}

			// Skip IQ mode sessions - they are only subject to max_session_time, not inactivity timeout
			isIQMode := mode == "iq" || mode == "iq48" || mode == "iq96" || mode == "iq192" || mode == "iq384"
			if isIQMode {
				continue
			}

			if inactive > sm.timeout {
				inactiveUUIDs[userSessionID] = true
				// Track session types for this UUID
				if uuidSessionTypes[userSessionID] == nil {
					uuidSessionTypes[userSessionID] = make(map[string]bool)
				}
				if isSpectrum {
					uuidSessionTypes[userSessionID]["spectrum"] = true
				} else {
					uuidSessionTypes[userSessionID]["audio"] = true
				}
			}
		}
	}
	sm.mu.RUnlock()

	// Collect UUIDs to kick (only kick each UUID once, excluding bypassed ones)
	for uuid := range inactiveUUIDs {
		if !bypassedUUIDs[uuid] {
			toKick = append(toKick, uuid)
		}
	}

	// Kick users that exceeded the inactivity timeout and record metrics
	for _, userSessionID := range toKick {
		log.Printf("Session timeout reached for user %s (inactive for %v) - kicking",
			userSessionID, sm.timeout)

		// Determine session type for metrics
		sessionTypes := uuidSessionTypes[userSessionID]
		var metricType string
		if sessionTypes["audio"] && sessionTypes["spectrum"] {
			metricType = "mixed"
		} else if sessionTypes["spectrum"] {
			metricType = "spectrum"
		} else {
			metricType = "audio"
		}

		// Record idle timeout kick in Prometheus
		if sm.prometheusMetrics != nil {
			sm.prometheusMetrics.RecordIdleTimeoutKick(metricType)
		}

		if _, err := sm.KickUserBySessionID(userSessionID); err != nil {
			log.Printf("Error kicking user %s for inactivity: %v", userSessionID, err)
		}
	}
}

// GetSessionCount returns the current number of active sessions
func (sm *SessionManager) GetSessionCount() int {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return len(sm.sessions)
}

// GetUniqueUserCount returns the current number of unique users (by user_session_id)
func (sm *SessionManager) GetUniqueUserCount() int {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return len(sm.userSessionUUIDs)
}

// GetDSPUserCount returns the number of audio sessions that currently have the
// DSP insert active (dspInsert != nil).  Spectrum sessions are never counted.
func (sm *SessionManager) GetDSPUserCount() int {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	count := 0
	for _, s := range sm.sessions {
		if s.IsSpectrum {
			continue
		}
		s.dspInsertMu.RLock()
		if s.dspInsert != nil {
			count++
		}
		s.dspInsertMu.RUnlock()
	}
	return count
}

// GetDSPFilterCount returns the number of audio sessions that currently have
// the DSP insert active with the given filter name.
func (sm *SessionManager) GetDSPFilterCount(filter string) int {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	count := 0
	for _, s := range sm.sessions {
		if s.IsSpectrum {
			continue
		}
		s.dspInsertMu.RLock()
		if s.dspInsert != nil && s.dspFilter == filter {
			count++
		}
		s.dspInsertMu.RUnlock()
	}
	return count
}

// DSPStats holds a snapshot of DSP usage metrics for the /admin/dsp-health endpoint.
type DSPStats struct {
	ActiveCount      int            // current sessions with DSP active
	FilterCounts     map[string]int // current active count per filter name
	RejectedCount    int64          // lifetime rejection count (capacity limit hit)
	PeakTotal        int64          // highest concurrent DSP user count ever seen
	PeakFilterCounts map[string]int // highest concurrent count ever seen per filter
}

// GetDSPStats returns a snapshot of current and historical DSP usage metrics.
func (sm *SessionManager) GetDSPStats() DSPStats {
	sm.mu.RLock()
	filterCounts := make(map[string]int)
	activeCount := 0
	for _, s := range sm.sessions {
		if s.IsSpectrum {
			continue
		}
		s.dspInsertMu.RLock()
		if s.dspInsert != nil {
			activeCount++
			filterCounts[s.dspFilter]++
		}
		s.dspInsertMu.RUnlock()
	}
	sm.mu.RUnlock()

	// Read peak counters (defined in audio_dsp_insert.go).
	dspPeakFilterMu.Lock()
	peakFilterCounts := make(map[string]int, len(dspPeakFilterCounts))
	for k, v := range dspPeakFilterCounts {
		peakFilterCounts[k] = v
	}
	dspPeakFilterMu.Unlock()

	return DSPStats{
		ActiveCount:      activeCount,
		FilterCounts:     filterCounts,
		RejectedCount:    atomic.LoadInt64(&dspRejectionCount),
		PeakTotal:        atomic.LoadInt64(&dspPeakTotal),
		PeakFilterCounts: peakFilterCounts,
	}
}

// GetNonBypassedUserCount returns the current number of unique non-bypassed users
// This counts users whose IPs are not in the timeout bypass list AND who did not
// authenticate with a bypass password.
func (sm *SessionManager) GetNonBypassedUserCount() int {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return sm.getNonBypassedUserCountLocked()
}

// getNonBypassedUserCountLocked returns the non-bypassed unique user count.
// MUST be called with sm.mu held (read or write).
func (sm *SessionManager) getNonBypassedUserCountLocked() int {
	nonBypassedUUIDs := make(map[string]bool)
	for _, session := range sm.sessions {
		if session.UserSessionID != "" {
			if !sm.config.Server.IsIPTimeoutBypassed(session.ClientIP, session.BypassPassword) {
				nonBypassedUUIDs[session.UserSessionID] = true
			}
		}
	}
	return len(nonBypassedUUIDs)
}

// getBypassedUserCountLocked returns the bypassed unique user count.
// MUST be called with sm.mu held (read or write).
func (sm *SessionManager) getBypassedUserCountLocked() int {
	bypassedUUIDs := make(map[string]bool)
	for _, session := range sm.sessions {
		if session.UserSessionID != "" {
			if sm.config.Server.IsIPTimeoutBypassed(session.ClientIP, session.BypassPassword) {
				bypassedUUIDs[session.UserSessionID] = true
			}
		}
	}
	return len(bypassedUUIDs)
}

// GetBypassedUserCount returns the current number of unique bypassed users.
func (sm *SessionManager) GetBypassedUserCount() int {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return sm.getBypassedUserCountLocked()
}

// protocolFromUserSessionID derives the client protocol from a user session ID.
// KiwiSDR and WebSDR front-ends mint their own IDs with a fixed prefix
// (see kiwi_websocket.go / websdr_websocket.go); native UberSDR clients supply
// a client-generated UUID with no prefix.
func protocolFromUserSessionID(uid string) string {
	switch {
	case strings.HasPrefix(uid, "kiwi-"):
		return "kiwi"
	case strings.HasPrefix(uid, "websdr-"):
		return "websdr"
	default:
		return "native"
	}
}

// UnifiedUserInfo is a protocol-agnostic view of a connected listener,
// used to present a unified user list across KiwiSDR, WebSDR, and native UberSDR interfaces.
type UnifiedUserInfo struct {
	UserSessionID string
	DisplayName   string // from userAgents map, or masked IP fallback
	FrequencyHz   uint64
	Mode          string
	ClientIP      string
	CreatedAt     time.Time
	Protocol      string // "kiwi", "websdr", or "native"
}

// GetNonBypassedAudioUsers returns one entry per unique non-bypassed audio listener,
// across all protocols (KiwiSDR, WebSDR, native UberSDR).
// Spectrum-only sessions, internal/bypassed sessions, and sessions with no tuned
// frequency (Frequency == 0) are excluded — zero-frequency sessions are transient
// states before the client has sent its first SET mod / tune command and must not
// appear in user lists.
func (sm *SessionManager) GetNonBypassedAudioUsers() []UnifiedUserInfo {
	return sm.GetAudioUsersForViewer("")
}

// GetAudioUsersForViewer is GetNonBypassedAudioUsers plus the viewer's own
// listener (viewerUserSessionID) even when it is bypassed, so a bypassed
// client still sees itself in its own user list without being shown to anyone
// else. An empty viewerUserSessionID gives exactly GetNonBypassedAudioUsers.
func (sm *SessionManager) GetAudioUsersForViewer(viewerUserSessionID string) []UnifiedUserInfo {
	sm.mu.RLock()
	defer sm.mu.RUnlock()

	seen := make(map[string]*UnifiedUserInfo)

	for _, session := range sm.sessions {
		// A secondary VFO is the same listener again, and the listener is where
		// their primary is tuned.
		if session.IsSpectrum || session.IsSecondary {
			continue
		}
		if session.ClientIP == "" {
			continue
		}
		if session.UserSessionID == "" {
			continue
		}
		if session.UserSessionID != viewerUserSessionID &&
			sm.config.Server.IsIPTimeoutBypassed(session.ClientIP, session.BypassPassword) {
			continue
		}
		// Skip sessions that have not yet been tuned to a frequency.
		// These are transient states (e.g. race between SET mod and streamAudio)
		// and must never appear in user lists as "(no identity) 0.00 KHz".
		if session.Frequency == 0 {
			continue
		}

		uid := session.UserSessionID
		if _, exists := seen[uid]; !exists {
			proto := protocolFromUserSessionID(uid)
			name := sm.userAgents[uid]
			// Fall back to a protocol label when no user-supplied name is available.
			if name == "" || name == kiwiClientIdentity || name == websdrClientIdentity ||
				strings.HasPrefix(name, "Mozilla/") || strings.HasPrefix(name, "Opera/") {
				switch proto {
				case "kiwi":
					name = "KiwiSDR"
				case "websdr":
					name = "WebSDR"
				default:
					name = "UberSDR"
				}
			}
			seen[uid] = &UnifiedUserInfo{
				UserSessionID: uid,
				DisplayName:   name,
				FrequencyHz:   session.Frequency,
				Mode:          session.Mode,
				ClientIP:      session.ClientIP,
				CreatedAt:     session.CreatedAt,
				Protocol:      proto,
			}
		} else {
			u := seen[uid]
			if session.Frequency > 0 {
				u.FrequencyHz = session.Frequency
				u.Mode = session.Mode
			}
		}
	}

	users := make([]UnifiedUserInfo, 0, len(seen))
	for _, u := range seen {
		users = append(users, *u)
	}
	// Sort by CreatedAt ascending (oldest user first) so each user keeps a
	// stable index across successive /~~othersjj polls.  Without this, Go's
	// random map iteration order causes the index — and therefore the colour
	// assigned by the WebSDR JS — to change every second.
	// UserSessionID is used as a tiebreaker for determinism.
	sort.Slice(users, func(i, j int) bool {
		if users[i].CreatedAt.Equal(users[j].CreatedAt) {
			return users[i].UserSessionID < users[j].UserSessionID
		}
		return users[i].CreatedAt.Before(users[j].CreatedAt)
	})
	return users
}

// HasUserSession reports whether any session (audio or spectrum) still exists
// for userSessionID.
func (sm *SessionManager) HasUserSession(userSessionID string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	_, exists := sm.userSessionUUIDs[userSessionID]
	return exists
}

// canAcceptNewUUIDLocked checks if a new UUID can be accepted without exceeding max_sessions.
// Only non-bypassed users count toward the limit — bypassed users (by IP or password)
// are admitted freely and must not consume slots that block regular users.
// Returns true if the UUID already exists OR if there's room for a new non-bypassed UUID.
// MUST be called with sm.mu held (read or write lock).
func (sm *SessionManager) canAcceptNewUUIDLocked(userSessionID string) bool {
	// If this UUID already has sessions, it's always allowed
	if _, exists := sm.userSessionUUIDs[userSessionID]; exists {
		return true
	}

	// Count only non-bypassed unique users toward the limit.
	// Bypassed users (IP list or password) are exempt and must not block regular users.
	nonBypassedCount := 0
	seen := make(map[string]bool)
	for _, session := range sm.sessions {
		if session.UserSessionID == "" || seen[session.UserSessionID] {
			continue
		}
		if !sm.config.Server.IsIPTimeoutBypassed(session.ClientIP, session.BypassPassword) {
			nonBypassedCount++
			seen[session.UserSessionID] = true
		}
	}

	return nonBypassedCount < sm.config.Server.MaxSessions
}

// CanAcceptNewUUID checks if a new UUID can be accepted without exceeding max_sessions.
// Only non-bypassed users count toward the limit — bypassed users (by IP or password)
// are admitted freely and must not consume slots that block regular users.
// Returns true if the UUID already exists OR if there's room for a new non-bypassed UUID.
func (sm *SessionManager) CanAcceptNewUUID(userSessionID string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return sm.canAcceptNewUUIDLocked(userSessionID)
}

// CanAcceptNewIP checks if a new UUID from an IP can be accepted without exceeding max_sessions_ip
// Returns true if max_sessions_ip is 0 (unlimited), if the UUID already exists for this IP,
// or if the IP has fewer unique UUIDs than the limit. Note: This limits unique UUIDs per IP, not total sessions.
func (sm *SessionManager) CanAcceptNewIP(clientIP, userSessionID string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()

	// If max_sessions_ip is 0 or not configured, allow unlimited
	if sm.config.Server.MaxSessionsIP <= 0 {
		return true
	}

	// If IP or UUID is empty, can't enforce limit properly
	if clientIP == "" || userSessionID == "" {
		return true
	}

	// Check if this UUID already exists for this IP
	if uuidSet, exists := sm.ipToUUIDs[clientIP]; exists {
		// If UUID already exists for this IP, always allow (same user, multiple sessions)
		if uuidSet[userSessionID] {
			return true
		}
		// New UUID for this IP, check if we've reached the limit
		return len(uuidSet) < sm.config.Server.MaxSessionsIP
	}
	// IP doesn't exist yet, so it's allowed
	return true
}

// SetUserAgent stores the User-Agent string for a user_session_id and updates last seen time
func (sm *SessionManager) SetUserAgent(userSessionID, userAgent string) {
	if userSessionID == "" {
		return
	}

	sm.mu.Lock()
	defer sm.mu.Unlock()

	sm.userAgents[userSessionID] = userAgent
	sm.userAgentLastSeen[userSessionID] = time.Now()
}

// GetUserAgent retrieves the User-Agent string for a user_session_id
func (sm *SessionManager) GetUserAgent(userSessionID string) string {
	if userSessionID == "" {
		return ""
	}

	sm.mu.RLock()
	defer sm.mu.RUnlock()

	return sm.userAgents[userSessionID]
}

// SetUUIDIP binds a UUID to an IP address (overwrites existing binding)
func (sm *SessionManager) SetUUIDIP(userSessionID, clientIP string) {
	if userSessionID == "" || clientIP == "" {
		return
	}

	sm.mu.Lock()
	defer sm.mu.Unlock()

	sm.uuidToIP[userSessionID] = clientIP
}

// GetUUIDIP retrieves the bound IP for a UUID
func (sm *SessionManager) GetUUIDIP(userSessionID string) string {
	if userSessionID == "" {
		return ""
	}

	sm.mu.RLock()
	defer sm.mu.RUnlock()

	return sm.uuidToIP[userSessionID]
}

// HasActiveAudioSession returns true if the given userSessionID currently has an
// active audio (non-spectrum) session.  This is used by the /api/lookup endpoint
// to ensure the caller is an active listener, not just a spectrum-only viewer.
func (sm *SessionManager) HasActiveAudioSession(userSessionID string) bool {
	if userSessionID == "" {
		return false
	}

	sm.mu.RLock()
	defer sm.mu.RUnlock()

	_, exists := sm.uuidAudioSessions[userSessionID]
	return exists
}

// IsUUIDBypassedByAnySession returns true if any active session associated with the
// given userSessionID has a ClientIP or BypassPassword that grants bypass privileges.
// This is used by the /api/lookup endpoint to enforce the bypassed_only restriction.
func (sm *SessionManager) IsUUIDBypassedByAnySession(userSessionID string) bool {
	if userSessionID == "" {
		return false
	}

	sm.mu.RLock()
	defer sm.mu.RUnlock()

	for _, session := range sm.sessions {
		if session.UserSessionID == userSessionID {
			if sm.config.Server.IsIPTimeoutBypassed(session.ClientIP, session.BypassPassword) {
				return true
			}
		}
	}
	return false
}

// PrefetchReverseDNS starts an async reverse DNS lookup for the given clientIP if one
// has not already been started. It is safe to call multiple times for the same IP —
// only the first call triggers a goroutine. The lookup is capped at 3 seconds to
// prevent a build-up of slow goroutines when many clients connect simultaneously.
func (sm *SessionManager) PrefetchReverseDNS(clientIP string) {
	if clientIP == "" {
		return
	}

	// Check under read lock first (fast path — already resolved or in progress)
	sm.rdnsMu.RLock()
	_, alreadyResolved := sm.rdnsResolved[clientIP]
	sm.rdnsMu.RUnlock()

	if alreadyResolved {
		return // Lookup already done or in progress for this IP
	}

	// Mark as in-progress under write lock before spawning goroutine,
	// so concurrent calls for the same IP don't each spawn their own goroutine.
	sm.rdnsMu.Lock()
	if _, alreadyResolved = sm.rdnsResolved[clientIP]; alreadyResolved {
		sm.rdnsMu.Unlock()
		return
	}
	// Mark resolved=false now to block further goroutines; will be set true when done.
	sm.rdnsResolved[clientIP] = false
	sm.rdnsMu.Unlock()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()

		r := &net.Resolver{}
		addrs, err := r.LookupAddr(ctx, clientIP)

		hostname := ""
		if err == nil && len(addrs) > 0 {
			// PTR records conventionally end with a trailing dot — strip it
			hostname = strings.TrimSuffix(addrs[0], ".")
		}

		sm.rdnsMu.Lock()
		sm.rdnsCache[clientIP] = hostname
		sm.rdnsResolved[clientIP] = true
		sm.rdnsMu.Unlock()

		if hostname != "" {
			log.Printf("rDNS: %s -> %s", clientIP, hostname)
		}
	}()
}

// GetReverseDNS returns the reverse DNS hostname for a clientIP.
// resolved=false means the lookup is still in progress (or was never started).
// resolved=true, hostname="" means the lookup completed but no PTR record was found.
// resolved=true, hostname!="" means a PTR record was found.
func (sm *SessionManager) GetReverseDNS(clientIP string) (hostname string, resolved bool) {
	if clientIP == "" {
		return "", false
	}

	sm.rdnsMu.RLock()
	defer sm.rdnsMu.RUnlock()

	resolved, exists := sm.rdnsResolved[clientIP]
	if !exists {
		return "", false
	}
	return sm.rdnsCache[clientIP], resolved
}

// AddAudioBytes atomically adds to the audio byte counter and updates sliding window
func (s *Session) AddAudioBytes(bytes uint64) {
	s.mu.Lock()
	s.AudioBytesSent += bytes

	// Add sample to sliding window
	now := time.Now()
	s.audioSamples = append(s.audioSamples, BytesSample{
		Timestamp: now,
		Bytes:     s.AudioBytesSent,
	})

	// Remove samples older than 1 second
	cutoff := now.Add(-1 * time.Second)
	for len(s.audioSamples) > 0 && s.audioSamples[0].Timestamp.Before(cutoff) {
		s.audioSamples = s.audioSamples[1:]
	}

	s.mu.Unlock()
}

// AddWaterfallBytes atomically adds to the waterfall byte counter and updates sliding window
func (s *Session) AddWaterfallBytes(bytes uint64) {
	s.mu.Lock()
	s.WaterfallBytesSent += bytes

	// Add sample to sliding window
	now := time.Now()
	s.waterfallSamples = append(s.waterfallSamples, BytesSample{
		Timestamp: now,
		Bytes:     s.WaterfallBytesSent,
	})

	// Remove samples older than 1 second
	cutoff := now.Add(-1 * time.Second)
	for len(s.waterfallSamples) > 0 && s.waterfallSamples[0].Timestamp.Before(cutoff) {
		s.waterfallSamples = s.waterfallSamples[1:]
	}

	s.mu.Unlock()
}

// GetAudioBytesPerSecond returns the current audio transfer rate in bytes/second
// including 33% overhead for protocol headers (WebSocket + TCP/IP)
func (s *Session) GetAudioBytesPerSecond() float64 {
	s.mu.RLock()
	defer s.mu.RUnlock()

	elapsed := time.Since(s.CreatedAt).Seconds()
	if elapsed == 0 {
		return 0
	}
	return float64(s.AudioBytesSent) / elapsed * 1.33
}

// GetAudioBytesPerHour returns the average audio transfer rate in bytes/hour
// including 33% overhead for protocol headers (WebSocket + TCP/IP)
func (s *Session) GetAudioBytesPerHour() float64 {
	return s.GetAudioBytesPerSecond() * 3600
}

// GetWaterfallBytesPerSecond returns the current waterfall transfer rate in bytes/second
// including 33% overhead for protocol headers (WebSocket + TCP/IP)
func (s *Session) GetWaterfallBytesPerSecond() float64 {
	s.mu.RLock()
	defer s.mu.RUnlock()

	elapsed := time.Since(s.CreatedAt).Seconds()
	if elapsed == 0 {
		return 0
	}
	return float64(s.WaterfallBytesSent) / elapsed * 1.33
}

// GetTotalBytesPerSecond returns the total transfer rate (audio + waterfall) in bytes/second
// including 33% overhead for protocol headers (WebSocket + TCP/IP)
func (s *Session) GetTotalBytesPerSecond() float64 {
	s.mu.RLock()
	defer s.mu.RUnlock()

	elapsed := time.Since(s.CreatedAt).Seconds()
	if elapsed == 0 {
		return 0
	}
	return float64(s.AudioBytesSent+s.WaterfallBytesSent) / elapsed * 1.33
}

// GetInstantaneousAudioKbps returns the instantaneous audio transfer rate in kbps
// using a 1-second sliding window, including 33% overhead for protocol headers
// (WebSocket framing, TCP/IP headers, etc.)
func (s *Session) GetInstantaneousAudioKbps() float64 {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if len(s.audioSamples) < 2 {
		return 0
	}

	// Get oldest and newest samples in the window
	oldest := s.audioSamples[0]
	newest := s.audioSamples[len(s.audioSamples)-1]

	// Calculate time difference
	duration := newest.Timestamp.Sub(oldest.Timestamp).Seconds()
	if duration == 0 {
		return 0
	}

	// Calculate bytes transferred in this window
	bytesDiff := newest.Bytes - oldest.Bytes

	// Convert to kbps (bytes/sec * 8 bits/byte / 1000)
	// Add 33% for protocol overhead (WebSocket + TCP/IP headers)
	payloadKbps := float64(bytesDiff) / duration * 8 / 1000
	return payloadKbps * 1.33
}

// GetInstantaneousWaterfallKbps returns the instantaneous waterfall transfer rate in kbps
// using a 1-second sliding window, including 33% overhead for protocol headers
// (WebSocket framing, TCP/IP headers, etc.)
func (s *Session) GetInstantaneousWaterfallKbps() float64 {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if len(s.waterfallSamples) < 2 {
		return 0
	}

	// Get oldest and newest samples in the window
	oldest := s.waterfallSamples[0]
	newest := s.waterfallSamples[len(s.waterfallSamples)-1]

	// Calculate time difference
	duration := newest.Timestamp.Sub(oldest.Timestamp).Seconds()
	if duration == 0 {
		return 0
	}

	// Calculate bytes transferred in this window
	bytesDiff := newest.Bytes - oldest.Bytes

	// Convert to kbps (bytes/sec * 8 bits/byte / 1000)
	// Add 33% for protocol overhead (WebSocket + TCP/IP headers)
	payloadKbps := float64(bytesDiff) / duration * 8 / 1000
	return payloadKbps * 1.33
}

// GetInstantaneousTotalKbps returns the total instantaneous transfer rate in kbps
// using a 1-second sliding window
func (s *Session) GetInstantaneousTotalKbps() float64 {
	return s.GetInstantaneousAudioKbps() + s.GetInstantaneousWaterfallKbps()
}

// GetSessionInfo returns information about a session
func (s *Session) GetInfo() map[string]interface{} {
	s.mu.RLock()
	defer s.mu.RUnlock()

	return map[string]interface{}{
		"id":          s.ID,
		"channel":     s.ChannelName,
		"ssrc":        s.SSRC,
		"frequency":   s.Frequency,
		"mode":        s.Mode,
		"bandwidth":   s.Bandwidth,
		"sample_rate": s.SampleRate,
		"channels":    s.Channels,
		"created_at":  s.CreatedAt,
		"last_active": s.LastActive,
	}
}

// GetSessionBySSRC retrieves a session by its SSRC
func (sm *SessionManager) GetSessionBySSRC(ssrc uint32) (*Session, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	session, ok := sm.ssrcToSession[ssrc]
	return session, ok
}

// WidebandSSRC returns the SSRC of the wideband spectrum session (session ID
// pattern "noisefloor-wideband-XXXXXXXX"), or 0 if it is not running.  This is
// the channel that carries SDR frontend status such as IF power.
func (sm *SessionManager) WidebandSSRC() uint32 {
	sm.mu.RLock()
	defer sm.mu.RUnlock()

	for id, session := range sm.sessions {
		if len(id) >= 19 && id[:19] == "noisefloor-wideband" {
			return session.SSRC
		}
	}
	return 0
}

// GetAllSessionsInfo returns information about all active sessions
func (sm *SessionManager) GetAllSessionsInfo() []map[string]interface{} {
	sm.mu.RLock()
	defer sm.mu.RUnlock()

	// Find the wideband session ID first (pattern: "noisefloor-wideband-XXXXXXXX")
	widebandSessionID := ""
	for id := range sm.sessions {
		if len(id) >= 19 && id[:19] == "noisefloor-wideband" {
			widebandSessionID = id
			break
		}
	}

	sessions := make([]map[string]interface{}, 0, len(sm.sessions))
	for _, session := range sm.sessions {
		session.mu.RLock()

		// Check if this is an internal session (no client IP = internal system session)
		isInternal := session.ClientIP == ""

		// Determine authentication method
		authMethod := ""
		isBypassed := false
		if session.BypassPassword != "" {
			// Session has a password stored, check if it's valid
			if sm.config.Server.IsIPTimeoutBypassed(session.ClientIP, session.BypassPassword) {
				authMethod = "password"
				isBypassed = true
			}
		} else if sm.config.Server.IsIPTimeoutBypassed(session.ClientIP) {
			// No password, but IP is in bypass list
			authMethod = "ip_bypass"
			isBypassed = true
		}

		info := map[string]interface{}{
			"id":                   session.ID,
			"channel":              session.ChannelName,
			"ssrc":                 fmt.Sprintf("0x%08x", session.SSRC),
			"frequency":            session.Frequency,
			"mode":                 session.Mode,
			"is_spectrum":          session.IsSpectrum,
			"is_shared_subscriber": session.IsSharedSubscriber,
			"vfo":                  session.VFO,
			"is_secondary":         session.IsSecondary,
			"source_ip":            session.SourceIP,
			"client_ip":            session.ClientIP,
			"user_session_id":      session.UserSessionID,
			"created_at":           session.CreatedAt.Format(time.RFC3339),
			"last_active":          session.LastActive.Format(time.RFC3339),
			"is_bypassed":          isBypassed,
			"is_internal":          isInternal,
			"auth_method":          authMethod,
			"country":              session.Country,
			"country_code":         session.CountryCode,
		}

		// If the source IP is a known trusted container, include its name so the
		// admin UI can display "via caddy" instead of "via 172.20.0.10".
		if session.SourceIP != "" && session.SourceIP != session.ClientIP {
			if name := sm.config.Server.GetContainerName(session.SourceIP); name != "" {
				info["source_name"] = name
			}
		}

		// Add type-specific info
		if session.IsSpectrum {
			info["bin_count"] = session.BinCount
			info["bin_bandwidth"] = session.BinBandwidth
		} else {
			info["sample_rate"] = session.SampleRate
			info["channels"] = session.Channels
			info["bandwidth_low"] = session.BandwidthLow
			info["bandwidth_high"] = session.BandwidthHigh
		}
		// Add user_session_first_seen if available
		if session.UserSessionID != "" {
			if firstSeen, exists := sm.userSessionFirst[session.UserSessionID]; exists {
				info["user_session_first_seen"] = firstSeen.Format(time.RFC3339)
			}
			// Add user_agent if available
			if userAgent, exists := sm.userAgents[session.UserSessionID]; exists {
				info["user_agent"] = userAgent
			}
		}

		// Add reverse DNS only when lookup has completed AND a PTR record was found.
		// Omit the field entirely while pending or when no PTR record exists.
		if session.ClientIP != "" {
			if hostname, resolved := sm.GetReverseDNS(session.ClientIP); resolved && hostname != "" {
				info["reverse_dns"] = hostname
			}
		}

		// Add throughput metrics (both average and instantaneous)
		// Calculate while we already have the session lock to avoid deadlock
		// Average throughput (since session start) - rounded to whole numbers
		// Includes 33% overhead for protocol headers (WebSocket + TCP/IP)
		elapsed := time.Since(session.CreatedAt).Seconds()
		var audioKbpsAvg, waterfallKbpsAvg, totalKbpsAvg int
		if elapsed > 0 {
			audioKbpsAvg = int(float64(session.AudioBytesSent) / elapsed * 8 / 1000 * 1.33)
			waterfallKbpsAvg = int(float64(session.WaterfallBytesSent) / elapsed * 8 / 1000 * 1.33)
			totalKbpsAvg = int(float64(session.AudioBytesSent+session.WaterfallBytesSent) / elapsed * 8 / 1000 * 1.33)
		}

		info["audio_kbps_avg"] = audioKbpsAvg
		info["waterfall_kbps_avg"] = waterfallKbpsAvg
		info["total_kbps_avg"] = totalKbpsAvg

		// Instantaneous throughput (1-second sliding window) - rounded to whole numbers
		// Includes 33% overhead for protocol headers (WebSocket + TCP/IP)
		var audioKbps, waterfallKbps int

		// Calculate audio instantaneous throughput
		if len(session.audioSamples) >= 2 {
			oldest := session.audioSamples[0]
			newest := session.audioSamples[len(session.audioSamples)-1]
			duration := newest.Timestamp.Sub(oldest.Timestamp).Seconds()
			if duration > 0 {
				bytesDiff := newest.Bytes - oldest.Bytes
				audioKbps = int(float64(bytesDiff) / duration * 8 / 1000 * 1.33)
			}
		}

		// Calculate waterfall instantaneous throughput
		if len(session.waterfallSamples) >= 2 {
			oldest := session.waterfallSamples[0]
			newest := session.waterfallSamples[len(session.waterfallSamples)-1]
			duration := newest.Timestamp.Sub(oldest.Timestamp).Seconds()
			if duration > 0 {
				bytesDiff := newest.Bytes - oldest.Bytes
				waterfallKbps = int(float64(bytesDiff) / duration * 8 / 1000 * 1.33)
			}
		}

		info["audio_kbps"] = audioKbps
		info["waterfall_kbps"] = waterfallKbps
		info["total_kbps"] = audioKbps + waterfallKbps

		// Indicate whether audio is currently being delivered over HTTP rather
		// than the WebSocket binary channel.  The admin panel uses this to show
		// a badge next to the audio kbps figure.
		session.httpAudioMu.Lock()
		info["http_audio_active"] = session.httpAudioChan != nil
		session.httpAudioMu.Unlock()

		// Add DX cluster connection status and throughput if handler is available and user has a session ID
		if session.UserSessionID != "" && sm.dxClusterWsHandler != nil {
			// Type assert to get the handler (using interface to avoid import cycle)
			if handler, ok := sm.dxClusterWsHandler.(interface {
				HasDXConnection(string) bool
				GetInstantaneousDXKbps(string) float64
			}); ok {
				// Check if user has an active DX cluster connection
				if handler.HasDXConnection(session.UserSessionID) {
					// User is connected - show throughput as whole number (0 if idle, >0 if active)
					dxKbps := handler.GetInstantaneousDXKbps(session.UserSessionID)
					info["dxcluster_kbps"] = int(dxKbps)
				}
			}
		}

		// Only include frontend_status for the wideband spectrum channel
		// All other sessions will get frontend status from a separate API endpoint
		// This avoids duplicating the same frontend data across all sessions
		if session.ID == widebandSessionID {
			if frontendStatus := sm.radiod.GetFrontendStatus(session.SSRC); frontendStatus != nil {
				// Helper function to sanitize float values for JSON (replace Inf/NaN with nil)
				sanitizeFloat := func(f float32) interface{} {
					if math.IsInf(float64(f), 0) || math.IsNaN(float64(f)) {
						return nil
					}
					return f
				}

				info["frontend_status"] = map[string]interface{}{
					"lna_gain":           frontendStatus.LNAGain,
					"mixer_gain":         frontendStatus.MixerGain,
					"if_gain":            frontendStatus.IFGain,
					"rf_gain":            sanitizeFloat(frontendStatus.RFGain),
					"rf_atten":           sanitizeFloat(frontendStatus.RFAtten),
					"rf_agc":             frontendStatus.RFAGC,
					"if_power":           sanitizeFloat(frontendStatus.IFPower),
					"ad_overranges":      frontendStatus.ADOverranges,
					"samples_since_over": frontendStatus.SamplesSinceOver,
					"last_update":        frontendStatus.LastUpdate.Format(time.RFC3339),
				}
			}
		}

		session.mu.RUnlock()

		sessions = append(sessions, info)
	}

	return sessions
}

// Shutdown cleanly destroys all active sessions
func (sm *SessionManager) Shutdown() {
	sm.mu.Lock()
	sessionIDs := make([]string, 0, len(sm.sessions))
	for id := range sm.sessions {
		sessionIDs = append(sessionIDs, id)
	}
	sm.mu.Unlock()

	log.Printf("Shutting down session manager: destroying %d active sessions", len(sessionIDs))

	for _, id := range sessionIDs {
		if err := sm.DestroySession(id); err != nil {
			log.Printf("Error destroying session %s during shutdown: %v", id, err)
		}
	}

	// Stop activity logger if enabled
	if sm.activityLogger != nil {
		sm.activityLogger.Stop()
	}

	log.Println("All sessions destroyed")
}

// IsUUIDKicked checks if a user_session_id has been kicked
func (sm *SessionManager) IsUUIDKicked(userSessionID string) bool {
	if userSessionID == "" {
		return false
	}

	sm.mu.RLock()
	defer sm.mu.RUnlock()

	expiry, exists := sm.kickedUUIDs[userSessionID]

	if !exists {
		return false
	}

	// Check if the kick has expired
	if time.Now().After(expiry) {
		// Expired, will be cleaned up by cleanup loop
		return false
	}

	return true
}

// ShouldLogKickedUUID returns true if a log message should be emitted for the
// given kicked UUID (at most once per minute), and records the current time so
// subsequent calls within the window return false. Safe for concurrent use.
func (sm *SessionManager) ShouldLogKickedUUID(userSessionID string) bool {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	if time.Since(sm.kickedUUIDLastLogged[userSessionID]) < time.Minute {
		return false
	}
	sm.kickedUUIDLastLogged[userSessionID] = time.Now()
	return true
}

// KickUserBySessionID destroys all sessions with the given user_session_id
// and adds the UUID to the kicked list to prevent reconnection
func (sm *SessionManager) KickUserBySessionID(userSessionID string) (int, error) {
	if userSessionID == "" {
		return 0, fmt.Errorf("user_session_id cannot be empty")
	}

	log.Printf("DEBUG: Kicking user_session_id: %s", userSessionID)

	sm.mu.Lock()
	// Add UUID to kicked list with expiry time
	sm.kickedUUIDs[userSessionID] = time.Now().Add(sm.kickedUUIDTTL)
	log.Printf("DEBUG: Added %s to kickedUUIDs map (size now: %d)", userSessionID, len(sm.kickedUUIDs))
	sm.mu.Unlock()

	sm.mu.RLock()
	var sessionsToKick []string
	for _, session := range sm.sessions {
		session.mu.RLock()
		if session.UserSessionID == userSessionID {
			sessionsToKick = append(sessionsToKick, session.ID)
			log.Printf("DEBUG: Found session to kick: %s (type: %s)", session.ID, func() string {
				if session.IsSpectrum {
					return "spectrum"
				}
				return "audio"
			}())
		}
		session.mu.RUnlock()
	}
	sm.mu.RUnlock()

	// Destroy all matching sessions (this closes the WebSocket connections)
	for _, sessionID := range sessionsToKick {
		if err := sm.DestroySession(sessionID); err != nil {
			log.Printf("Error kicking session %s: %v", sessionID, err)
		}
	}

	log.Printf("Kicked user with session ID %s (%d session(s) destroyed, UUID blacklisted for %v)",
		userSessionID, len(sessionsToKick), sm.kickedUUIDTTL)
	return len(sessionsToKick), nil
}

// KickUserByIP destroys all sessions from the given IP address or CIDR range.
// The ipOrCIDR parameter may be a plain IP ("1.2.3.4") or a CIDR range ("10.0.0.0/24").
func (sm *SessionManager) KickUserByIP(ipOrCIDR string) (int, error) {
	if ipOrCIDR == "" {
		return 0, fmt.Errorf("IP address cannot be empty")
	}

	// Pre-parse the ban target once so we don't repeat the work per session
	matchFn := buildIPMatchFunc(ipOrCIDR)

	sm.mu.RLock()
	var sessionsToKick []string
	for _, session := range sm.sessions {
		session.mu.RLock()
		// Check both client IP and source IP
		if matchFn(session.ClientIP) || matchFn(session.SourceIP) {
			sessionsToKick = append(sessionsToKick, session.ID)
		}
		session.mu.RUnlock()
	}
	sm.mu.RUnlock()

	// Destroy all matching sessions
	for _, sessionID := range sessionsToKick {
		if err := sm.DestroySession(sessionID); err != nil {
			log.Printf("Error kicking session %s: %v", sessionID, err)
		}
	}

	log.Printf("Kicked user from IP/CIDR %s (%d session(s) destroyed)", ipOrCIDR, len(sessionsToKick))
	return len(sessionsToKick), nil
}

// buildIPMatchFunc returns a function that reports whether a given real IP address
// matches the supplied ban target, which may be a plain IP or a CIDR range.
func buildIPMatchFunc(ipOrCIDR string) func(string) bool {
	// Try CIDR first
	if _, network, err := net.ParseCIDR(ipOrCIDR); err == nil {
		return func(ip string) bool {
			if ip == "" {
				return false
			}
			parsed := net.ParseIP(ip)
			if parsed == nil {
				return false
			}
			return network.Contains(parsed)
		}
	}
	// Plain IP — exact match
	return func(ip string) bool {
		return ip != "" && ip == ipOrCIDR
	}
}

// KickUsersByCountry destroys all sessions from the given country code
func (sm *SessionManager) KickUsersByCountry(countryCode string, geoIPService *GeoIPService) (int, error) {
	if countryCode == "" {
		return 0, fmt.Errorf("country code cannot be empty")
	}

	if geoIPService == nil || !geoIPService.IsEnabled() {
		return 0, fmt.Errorf("GeoIP service not available")
	}

	// Convert to uppercase for consistency
	countryCode = strings.ToUpper(countryCode)

	sm.mu.RLock()
	var sessionsToKick []string
	for _, session := range sm.sessions {
		session.mu.RLock()
		clientIP := session.ClientIP
		session.mu.RUnlock()

		// Skip sessions without a client IP
		if clientIP == "" {
			continue
		}

		// Look up the country for this IP
		_, sessionCountryCode := geoIPService.LookupSafe(clientIP)
		if sessionCountryCode == countryCode {
			sessionsToKick = append(sessionsToKick, session.ID)
		}
	}
	sm.mu.RUnlock()

	// Destroy all matching sessions
	for _, sessionID := range sessionsToKick {
		if err := sm.DestroySession(sessionID); err != nil {
			log.Printf("Error kicking session %s: %v", sessionID, err)
		}
	}

	log.Printf("Kicked users from country %s (%d session(s) destroyed)", countryCode, len(sessionsToKick))
	return len(sessionsToKick), nil
}

// KickUsersByASN destroys all sessions whose client IP belongs to the given ASN
func (sm *SessionManager) KickUsersByASN(asn uint, geoIPService *GeoIPService) (int, error) {
	if asn == 0 {
		return 0, fmt.Errorf("ASN cannot be zero")
	}

	if geoIPService == nil || !geoIPService.IsEnabled() || !geoIPService.IsASNEnabled() {
		return 0, fmt.Errorf("ASN GeoIP service not available")
	}

	sm.mu.RLock()
	var sessionsToKick []string
	for _, session := range sm.sessions {
		session.mu.RLock()
		clientIP := session.ClientIP
		session.mu.RUnlock()

		if clientIP == "" {
			continue
		}

		sessionASN, _, err := geoIPService.GetASN(clientIP)
		if err != nil {
			continue
		}
		if sessionASN == asn {
			sessionsToKick = append(sessionsToKick, session.ID)
		}
	}
	sm.mu.RUnlock()

	for _, sessionID := range sessionsToKick {
		if err := sm.DestroySession(sessionID); err != nil {
			log.Printf("Error kicking session %s: %v", sessionID, err)
		}
	}

	log.Printf("Kicked users from AS%d (%d session(s) destroyed)", asn, len(sessionsToKick))
	return len(sessionsToKick), nil
}

// KickUsersByUserAgent destroys every session whose User-Agent matches re.
// Bypassed sessions (timeout_bypass_ips or a valid bypass password) are left
// alone, matching the enforcement rule that bypassed users are never blocked
// by a User-Agent ban.
func (sm *SessionManager) KickUsersByUserAgent(re *regexp.Regexp) (int, error) {
	if re == nil {
		return 0, fmt.Errorf("nil pattern")
	}

	sm.mu.RLock()
	var sessionsToKick []string
	for _, session := range sm.sessions {
		session.mu.RLock()
		userSessionID := session.UserSessionID
		clientIP := session.ClientIP
		bypassPassword := session.BypassPassword
		session.mu.RUnlock()

		if sm.config.Server.IsIPTimeoutBypassed(clientIP, bypassPassword) {
			continue
		}

		userAgent := sm.userAgents[userSessionID]
		if userAgent == "" {
			continue
		}
		if re.MatchString(userAgent) {
			sessionsToKick = append(sessionsToKick, session.ID)
		}
	}
	sm.mu.RUnlock()

	for _, sessionID := range sessionsToKick {
		if err := sm.DestroySession(sessionID); err != nil {
			log.Printf("Error kicking session %s: %v", sessionID, err)
		}
	}

	log.Printf("Kicked users matching User-Agent pattern %s (%d session(s) destroyed)", re, len(sessionsToKick))
	return len(sessionsToKick), nil
}

// GetActiveUserAgents returns the distinct User-Agent strings currently known
// to the session manager, sorted. Used by the admin regex tester so operators
// can try a pattern against real traffic before committing to a ban.
func (sm *SessionManager) GetActiveUserAgents() []string {
	sm.mu.RLock()
	defer sm.mu.RUnlock()

	seen := make(map[string]bool, len(sm.userAgents))
	result := make([]string, 0, len(sm.userAgents))
	for _, ua := range sm.userAgents {
		if ua == "" || seen[ua] {
			continue
		}
		seen[ua] = true
		result = append(result, ua)
	}

	sort.Strings(result)
	return result
}

// GetSampleRate returns the session's sample rate
func (s *Session) GetSampleRate() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.SampleRate
}

// AttachAudioExtensionTap attaches an audio extension tap to this session
// The tap receives a copy of all PCM audio with timestamps sent to the user
func (s *Session) AttachAudioExtensionTap(audioChan chan AudioSample) {
	s.audioExtensionMu.Lock()
	s.audioExtensionChan = audioChan
	s.audioExtensionMu.Unlock()
}

// DetachAudioExtensionTap removes the audio extension tap from this session
func (s *Session) DetachAudioExtensionTap() {
	s.audioExtensionMu.Lock()
	s.audioExtensionChan = nil
	s.audioExtensionMu.Unlock()
}

// HasAudioExtension returns true if an audio extension tap is currently attached.
// Use this to avoid expensive allocations (e.g. int16 conversion) when no extension is running.
func (s *Session) HasAudioExtension() bool {
	s.audioExtensionMu.RLock()
	has := s.audioExtensionChan != nil
	s.audioExtensionMu.RUnlock()
	return has
}

// SendAudioToExtension sends PCM audio with timestamps to the attached extension (if any)
// This should be called from the audio receiver when sending audio to the user
//
// The read lock is held across the send, not merely across the load of the
// channel. Releasing it first left this holding a copy of a channel that the
// detach path was free to close in the gap, and a send on a closed channel is
// "ready", so the select chose it over the default and panicked -- the
// "panic: send on closed channel" of 2026-09-02, where an sstv detach landed
// between the load and the send. Holding the read lock makes
// CloseAudioExtensionTap's write lock wait for every in-flight send instead.
// The send is non-blocking (default case), so the lock is never held for
// longer than a channel enqueue.
func (s *Session) SendAudioToExtension(audioSample AudioSample) {
	s.audioExtensionMu.RLock()
	defer s.audioExtensionMu.RUnlock()

	if s.audioExtensionChan == nil {
		return
	}

	select {
	case s.audioExtensionChan <- audioSample:
	default:
		// Drop if extension can't keep up (non-blocking)
	}
}

// CloseAudioExtensionTap detaches ch and closes it in a single critical
// section. Extension consumers use the close as their exit signal, so the
// channel has to be closed rather than merely dropped; doing it under the
// write lock is what makes that safe, since no sender can hold the read lock
// at the same moment. Only clear the field if ch is still the attached tap --
// a later attach may already have installed its own, which must survive.
func (s *Session) CloseAudioExtensionTap(ch chan AudioSample) {
	s.audioExtensionMu.Lock()
	defer s.audioExtensionMu.Unlock()

	if s.audioExtensionChan == ch {
		s.audioExtensionChan = nil
	}
	close(ch)
}

// audioKeepaliveInterval is how often keepaliveAudioChannels refreshes the
// lifetime of every live audio channel. Five of these fit inside
// audioLifetimeFrames; see there for why that margin is the number it is.
const audioKeepaliveInterval = 3 * time.Second

// keepaliveAudioChannels refreshes the self-destruct timer on every live audio
// channel, so radiod reaps them by itself if ubersdr stops running.
//
// This replaces the orphan sweep that used to run here. That sweep disabled any
// SSRC present in radiod's status cache with no matching session, which meant it
// would also tear down channels created by anything else sharing the same
// radiod. Expressing the intent as a lifetime instead keeps cleanup scoped to
// channels we created: radiod expires ours because we stopped refreshing them,
// and never touches anyone else's.
//
// Spectrum channels are excluded -- they carry their own, shorter lifetime and
// are already refreshed by the poll loop in user_spectrum.go.
func (sm *SessionManager) keepaliveAudioChannels() {
	ticker := time.NewTicker(audioKeepaliveInterval)
	defer ticker.Stop()

	for range ticker.C {
		// Snapshot under the lock and send outside it, so a slow socket cannot
		// stall session creation or teardown.
		sm.mu.RLock()
		ssrcs := make([]uint32, 0, len(sm.sessions))
		for _, session := range sm.sessions {
			if session.IsSpectrum {
				continue // refreshed by the spectrum poll loop
			}
			ssrcs = append(ssrcs, session.SSRC)
		}
		sm.mu.RUnlock()

		for _, ssrc := range ssrcs {
			if err := sm.radiod.RefreshAudioLifetime(ssrc); err != nil {
				log.Printf("Failed to refresh lifetime for audio channel 0x%08x: %v", ssrc, err)
			}
		}
	}
}
