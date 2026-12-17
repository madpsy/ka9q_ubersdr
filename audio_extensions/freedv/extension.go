package freedv

import (
	"fmt"
	"log"
	"strings"
	"sync"
	"time"
)

/*
 * FreeDV Extension Wrapper
 * Integrates freedv-ka9q subprocess with UberSDR audio extension framework
 *
 * The binary at /opt/freedv/freedv-ka9q reads raw int16 PCM from stdin and
 * writes decoded int16 PCM to stdout only when a valid RADE signal is present.
 */

const binaryPath = "/opt/freedv/freedv-ka9q"

// enableReporting controls whether FreeDV Reporter arguments are passed to the binary.
// Set to true to enable --reporting-callsign / --reporting-locator / --reporting-freq-hz.
const enableReporting = false

// restartCooldown is the minimum time that must elapse between a Stop() and the next
// successful Start(). This prevents rapid restart loops that can destabilise the binary.
// Set to 0 to disable the cooldown entirely.
const restartCooldown = 2 * time.Second

// defaultMaxFreqHz is the fallback upper bound when the main package has not
// supplied the receiver's real range — the value this extension used to hardcode.
const defaultMaxFreqHz = 30_000_000

// maxFreqHz is the top of the receiver's tuning range, from GlobalConfig when it is
// set and defaultMaxFreqHz otherwise.
func maxFreqHz() int {
	if GlobalConfig != nil && GlobalConfig.MaxFrequencyHz > 0 {
		return GlobalConfig.MaxFrequencyHz
	}
	return defaultMaxFreqHz
}

// outputSampleRate is the fixed output sample rate for decoded audio.
// 16 kHz is the standard Opus wideband rate — better voice quality than 12 kHz
// with minimal bandwidth increase, and natively supported by the Web Audio API.
const outputSampleRate = 16000

// reportingMessage is the fixed message sent to FreeDV Reporter
const reportingMessage = "UberSDR Decoder"

// GlobalConfigProvider holds instance-level configuration set by the main package.
// Callsign and locator come from the UberSDR instance config, not from the frontend.
type GlobalConfigProvider struct {
	Callsign string // Station callsign (config.Admin.Callsign)
	Locator  string // Maidenhead grid square (derived from config.Admin.GPS lat/lon)
	MaxUsers int    // Maximum concurrent users (0 = unlimited, default: 10)
	// MaxFrequencyHz is the top of the receiver's tuning range (config.Receiver.MaxFrequency).
	// Zero means "not supplied": maxFreqHz falls back to defaultMaxFreqHz.
	MaxFrequencyHz int
	OpusBitrate    int // audio.opus.bitrate, the listener encoder's bitrate
	OpusComplexity int // audio.opus.complexity, the listener encoder's complexity
}

// The main package's audio.opus defaults, for when GlobalConfig leaves them
// unset.
const (
	defaultOpusBitrate    = 48000
	defaultOpusComplexity = 3 // must match defaultOpusComplexity in the main package's config.go
)

// GlobalConfig is set by main package before the extension is registered
var GlobalConfig *GlobalConfigProvider

// activeUserCount tracks the number of concurrent FreeDV users
var activeUserCount int
var activeUserMutex sync.Mutex

// lastStopTimes records when each session's FreeDV extension was last stopped,
// keyed by session ID. Used to enforce the per-user restartCooldown.
var lastStopTimes = make(map[string]time.Time)
var lastStopMutex sync.Mutex

// AudioExtensionParams contains audio stream parameters
type AudioExtensionParams struct {
	SampleRate    int
	Channels      int
	BitsPerSample int
}

// AudioSample contains PCM audio data with timing information
type AudioSample struct {
	PCMData      []int16 // PCM audio samples (mono, int16)
	RTPTimestamp uint32  // RTP timestamp from radiod (for jitter/loss detection)
	GPSTimeNs    int64   // GPS-synchronized Unix time in nanoseconds (packet arrival time)
}

// AudioExtension interface for extensible audio processors
type AudioExtension interface {
	Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error
	Stop() error
	GetName() string
}

// FreeDVExtension wraps the freedv-ka9q subprocess as an AudioExtension
type FreeDVExtension struct {
	// Guards the max_users release; see Stop.
	stopOnce sync.Once

	decoder   *FreeDVDecoder
	config    FreeDVConfig
	sessionID string // used to key the per-session restart cooldown
}

// FreeDVConfig holds configuration for the FreeDV extension
type FreeDVConfig struct {
	InputSampleRate  int    // Sample rate fed to the binary (matches audioParams.SampleRate)
	OutputSampleRate int    // Sample rate the binary outputs decoded audio at
	Callsign         string // FreeDV Reporter callsign (from instance config)
	Locator          string // FreeDV Reporter Maidenhead grid square (from instance config)
	FreqHz           int64  // FreeDV Reporter frequency in Hz (from frontend, 0 = disabled)
	Message          string // Optional FreeDV Reporter user message (from frontend)
	OpusBitrate      int    // Opus bitrate for the decoded audio, bits/s
	OpusComplexity   int    // Opus complexity, 0-10
}

// NewFreeDVExtension creates a new FreeDV audio extension
func NewFreeDVExtension(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (*FreeDVExtension, error) {
	// Extract session ID (injected by the audio extension manager)
	sessionID, _ := extensionParams["session_id"].(string)

	// Enforce per-user restart cooldown — reject if not enough time has passed since this
	// session's last Stop(). Other users are unaffected.
	if restartCooldown > 0 && sessionID != "" {
		lastStopMutex.Lock()
		lastStop := lastStopTimes[sessionID]
		lastStopMutex.Unlock()
		if !lastStop.IsZero() {
			if remaining := restartCooldown - time.Since(lastStop); remaining > 0 {
				return nil, fmt.Errorf("FreeDV decoder restarted too quickly — please wait %.1f more second(s) before reconnecting", remaining.Seconds())
			}
		}
	}

	// Validate audio parameters
	//
	// Deliberately before the max_users accounting below: a refused attach must
	// not consume a slot. It used to, and because a failed constructor never
	// reaches Stop() the slot was gone for the life of the process — ten
	// attaches from an IQ session were enough to lock every user out of FreeDV
	// until a restart.
	if audioParams.Channels != 1 {
		return nil, fmt.Errorf("FreeDV requires mono audio (got %d channels)", audioParams.Channels)
	}
	if audioParams.BitsPerSample != 16 {
		return nil, fmt.Errorf("FreeDV requires 16-bit audio (got %d bits)", audioParams.BitsPerSample)
	}

	// FreeDV RADE only makes sense on SSB modes (USB or LSB).
	// Reject any other mode immediately so the user gets a clear error.
	// Normalise to uppercase so "usb"/"lsb" (from the session) and "USB"/"LSB" both match.
	tunedMode := strings.ToUpper(extensionParams["tuned_mode"].(string))
	switch tunedMode {
	case "USB", "LSB":
		// valid
	default:
		rawMode, _ := extensionParams["tuned_mode"].(string)
		return nil, fmt.Errorf("FreeDV requires USB or LSB mode (current mode: %q)", rawMode)
	}

	// Everything is valid; now take a slot. Released again if the decoder
	// cannot be built, so a run of failures cannot exhaust the limit either.
	countedUser := false
	if GlobalConfig != nil && GlobalConfig.MaxUsers > 0 {
		activeUserMutex.Lock()
		if activeUserCount >= GlobalConfig.MaxUsers {
			currentCount := activeUserCount
			activeUserMutex.Unlock()
			return nil, fmt.Errorf("maximum FreeDV users reached (%d/%d)", currentCount, GlobalConfig.MaxUsers)
		}
		activeUserCount++
		currentCount := activeUserCount
		countedUser = true
		activeUserMutex.Unlock()
		log.Printf("[FreeDV Extension] User connected (%d/%d)", currentCount, GlobalConfig.MaxUsers)
	}
	releaseSlot := func() {
		if !countedUser {
			return
		}
		activeUserMutex.Lock()
		if activeUserCount > 0 {
			activeUserCount--
		}
		activeUserMutex.Unlock()
		countedUser = false
	}

	config := FreeDVConfig{
		InputSampleRate:  audioParams.SampleRate,
		OutputSampleRate: outputSampleRate, // fixed — not user-configurable
		OpusBitrate:      defaultOpusBitrate,
		OpusComplexity:   defaultOpusComplexity,
	}

	// Callsign and locator come from the UberSDR instance configuration, not the frontend
	if GlobalConfig != nil {
		config.Callsign = GlobalConfig.Callsign
		config.Locator = GlobalConfig.Locator
		if GlobalConfig.OpusBitrate > 0 {
			config.OpusBitrate = GlobalConfig.OpusBitrate
		}
		if GlobalConfig.OpusComplexity > 0 {
			config.OpusComplexity = GlobalConfig.OpusComplexity
		}
	}

	// tuned_frequency_hz is injected automatically by the audio extension manager
	// from the session's current tuned frequency. It is a uint64 in the session,
	// but arrives here as uint64 via extensionParams.
	// 0 means no session frequency is known → FreeDV Reporter disabled.
	if freq, ok := extensionParams["tuned_frequency_hz"].(uint64); ok {
		if freq > uint64(maxFreqHz()) {
			log.Printf("[FreeDV Extension] tuned_frequency_hz %d Hz exceeds the receiver range (%d Hz) — FreeDV Reporter disabled", freq, maxFreqHz())
		} else {
			config.FreqHz = int64(freq)
		}
	}

	// Reporting message is always hardcoded
	config.Message = reportingMessage

	decoder, err := NewFreeDVDecoder(config)
	if err != nil {
		releaseSlot()
		return nil, fmt.Errorf("failed to create FreeDV decoder: %w", err)
	}

	log.Printf("[FreeDV Extension] Created: input=%d Hz, output=%d Hz, binary=%s",
		config.InputSampleRate, config.OutputSampleRate, binaryPath)

	if config.Callsign != "" && config.Locator != "" && config.FreqHz > 0 {
		log.Printf("[FreeDV Extension] FreeDV Reporter enabled: callsign=%s, locator=%s, freq=%d Hz",
			config.Callsign, config.Locator, config.FreqHz)
	} else {
		log.Printf("[FreeDV Extension] FreeDV Reporter disabled (callsign=%q, locator=%q, freq_hz=%d)",
			config.Callsign, config.Locator, config.FreqHz)
	}

	return &FreeDVExtension{
		decoder:   decoder,
		config:    config,
		sessionID: sessionID,
	}, nil
}

// Start begins processing audio
func (e *FreeDVExtension) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	return e.decoder.Start(audioChan, resultChan)
}

// Stop stops the extension and kills the subprocess
func (e *FreeDVExtension) Stop() error {
	// Release the slot once however many times Stop is called. The manager
	// stops an extension whose Start failed as well as on ordinary teardown,
	// and a double decrement would drift the count downwards until the limit
	// meant nothing.
	e.stopOnce.Do(func() {
		if GlobalConfig == nil || GlobalConfig.MaxUsers <= 0 {
			return
		}
		activeUserMutex.Lock()
		if activeUserCount > 0 {
			activeUserCount--
		}
		currentCount := activeUserCount
		activeUserMutex.Unlock()
		log.Printf("[FreeDV Extension] User disconnected (%d/%d)", currentCount, GlobalConfig.MaxUsers)
	})

	err := e.decoder.Stop()

	// Record the stop time for this session so the per-user cooldown can be enforced on the next Start()
	if e.sessionID != "" {
		lastStopMutex.Lock()
		lastStopTimes[e.sessionID] = time.Now()
		lastStopMutex.Unlock()
	}

	return err
}

// GetName returns the extension name
func (e *FreeDVExtension) GetName() string {
	return "freedv"
}

// CrashChan returns a channel that receives an error if the subprocess crashes
// while the decoder is still supposed to be running.
func (e *FreeDVExtension) CrashChan() <-chan error {
	return e.decoder.CrashChan()
}
