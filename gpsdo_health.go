package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// GPSDODeviceStatus mirrors the device_status object from the leobodnar /json endpoint.
type GPSDODeviceStatus struct {
	GPSLock        bool   `json:"gps_lock"`
	PLLLock        bool   `json:"pll_lock"`
	AntennaOK      bool   `json:"antenna_ok"`
	Mode           string `json:"mode"`
	Output1Enabled bool   `json:"output1_enabled"`
	Output1PPS     bool   `json:"output1_pps"`
	Output1Drive   string `json:"output1_drive"`
	FrequencyHz    int64  `json:"frequency_hz"`
}

// GPSDOGPSStatus mirrors the gps object from the leobodnar /json endpoint.
type GPSDOGPSStatus struct {
	DatetimeUTC string  `json:"datetime_utc"`
	Fix         string  `json:"fix"`
	FixMode     string  `json:"fix_mode"`
	SatsUsed    int     `json:"sats_used"`
	GPSInView   int     `json:"gps_in_view"`
	GLOInView   int     `json:"glo_in_view"`
	HDOP        float64 `json:"hdop"`
	VDOP        float64 `json:"vdop"`
	PDOP        float64 `json:"pdop"`
	AltitudeM   float64 `json:"altitude_m"`
	SpeedKnots  float64 `json:"speed_knots"`
	Latitude    float64 `json:"latitude"`
	Longitude   float64 `json:"longitude"`
}

// GPSDOSnapshot is the full response from the leobodnar /json endpoint.
// The leobodnar container reports the HID device path in the "device" field
// (e.g. "/dev/hidraw0").  A non-empty Device means the USB HID device is present.
type GPSDOSnapshot struct {
	Device       string             `json:"device"` // HID device path, e.g. "/dev/hidraw0" — non-empty means device present
	Serial       string             `json:"serial"` // Serial/TTY path, e.g. "/dev/ttyACM0"
	DeviceStatus *GPSDODeviceStatus `json:"device_status"`
	GPS          *GPSDOGPSStatus    `json:"gps"`
}

// GPSDOHealthStatus is the response for the /admin/gpsdo-health endpoint.
type GPSDOHealthStatus struct {
	Enabled      bool               `json:"enabled"`
	Healthy      bool               `json:"healthy"`
	Issues       []string           `json:"issues"`
	Device       string             `json:"device,omitempty"`
	Serial       string             `json:"serial,omitempty"`
	DeviceStatus *GPSDODeviceStatus `json:"device_status,omitempty"`
	GPS          *GPSDOGPSStatus    `json:"gps,omitempty"`
	LastChecked  string             `json:"last_checked"`
	// Receiver is this instance's front end and the frequency it takes, from
	// radiod's config; Presets every receiver the setup pages offer to configure
	// the GPSDO for, the detected one among them.
	Receiver GPSDOPreset   `json:"receiver"`
	Presets  []GPSDOPreset `json:"presets"`
}

const gpsdoExpectedMode = "PLL"

// GPSDOPreset is a receiver the Leo Bodnar can discipline, and the reference
// frequency it takes on its clock input.
type GPSDOPreset struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	FrequencyHz int64  `json:"frequency_hz"`
}

// gpsdoPresets are the receivers UberSDR runs on, the RX888 first because it is
// the default. The RX888 Mk II takes 27 MHz on REF IN; a Hermes-Lite 2 locks its
// 76.8 MHz clock to a 10 MHz reference; a Web-888 takes 10 MHz on EXT CLK, once
// ext_clock is on in its own config.
var gpsdoPresets = []GPSDOPreset{
	{ID: "rx888", Label: "RX888 Mk II", FrequencyHz: 27_000_000},
	{ID: "hl2", Label: "Hermes-Lite 2", FrequencyHz: 10_000_000},
	{ID: "web888", Label: "Web-888", FrequencyHz: 10_000_000},
}

// gpsdoPresetForDevice is the preset for a radiod front end driver: "hl2" is a
// Hermes-Lite 2, "web888" a Web-888, and anything else (an RX888, or a config naming
// nothing) the RX888.
func gpsdoPresetForDevice(device string) GPSDOPreset {
	for _, p := range gpsdoPresets {
		if p.ID == device {
			return p
		}
	}
	return gpsdoPresets[0]
}

// gpsdoRadiodConfPath is the radiod config the receiver is read from. A variable
// for the tests; RadiodConfPath everywhere else.
var gpsdoRadiodConfPath = RadiodConfPath

// The receiver is read from radiod's config on demand, and kept until the file
// changes: the health checks run every second, and the hardware is whatever the
// file says now — switching front ends is a config edit and a radiod restart,
// not an UberSDR one.
var gpsdoReceiverCache struct {
	sync.Mutex
	path    string
	modTime time.Time
	size    int64
	preset  GPSDOPreset
	valid   bool
}

// gpsdoReceiverPreset is the receiver this instance runs, from radiod's config,
// and so the frequency the GPSDO should be set to. An unreadable config is an
// RX888, which is what radiodFrontend makes of a config naming no hardware.
func gpsdoReceiverPreset() GPSDOPreset {
	path := gpsdoRadiodConfPath
	c := &gpsdoReceiverCache
	c.Lock()
	defer c.Unlock()

	info, err := os.Stat(path)
	if err != nil {
		c.valid = false
		return gpsdoPresets[0]
	}
	if c.valid && c.path == path && c.modTime.Equal(info.ModTime()) && c.size == info.Size() {
		return c.preset
	}
	data, err := os.ReadFile(path)
	if err != nil {
		c.valid = false
		return gpsdoPresets[0]
	}
	c.path, c.modTime, c.size = path, info.ModTime(), info.Size()
	c.preset = gpsdoPresetForDevice(radiodDeviceFromConfBytes(data))
	c.valid = true
	return c.preset
}

// gpsdoExpectedFrequencyHz is the reference this receiver takes: 27 MHz for an
// RX888, 10 MHz for a Hermes-Lite 2 or a Web-888.
func gpsdoExpectedFrequencyHz() int64 {
	return gpsdoReceiverPreset().FrequencyHz
}

// gpsdoMHz is a frequency in MHz without trailing zeros: 27, 10, 10.5.
func gpsdoMHz(hz int64) string {
	return strconv.FormatFloat(float64(hz)/1e6, 'f', -1, 64)
}

// gpsdoFrequencyIssue is the health issue for a GPSDO set to the wrong frequency
// for this receiver, or "" when it is right. One sentence, shared by the admin
// monitor, the health endpoint and Telegram, so they agree.
func gpsdoFrequencyIssue(ds *GPSDODeviceStatus) string {
	p := gpsdoReceiverPreset()
	if ds == nil || ds.FrequencyHz == p.FrequencyHz {
		return ""
	}
	return fmt.Sprintf("Frequency is %s MHz (the %s needs %s MHz)",
		gpsdoMHz(ds.FrequencyHz), p.Label, gpsdoMHz(p.FrequencyHz))
}

// fetchGPSDOSnapshot performs a single HTTP GET to the leobodnar container's
// /json endpoint and returns the decoded snapshot.  A 5-second timeout is used.
// Returns an error if the container is unreachable or returns invalid JSON.
func fetchGPSDOSnapshot(config *Config) (*GPSDOSnapshot, error) {
	url := fmt.Sprintf("http://%s:%d/json", config.GPSDO.Host, config.GPSDO.Port)
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		return nil, fmt.Errorf("cannot reach leobodnar container: %w", err)
	}
	defer resp.Body.Close()

	var snapshot GPSDOSnapshot
	if err := json.NewDecoder(resp.Body).Decode(&snapshot); err != nil {
		return nil, fmt.Errorf("invalid JSON from leobodnar container: %w", err)
	}
	return &snapshot, nil
}

// gpsdoFullyOperational returns true when the snapshot indicates the Leo Bodnar
// LBE-1420 is physically connected and all health criteria are met:
//   - device non-empty (USB HID device present, e.g. "/dev/hidraw0")
//   - GPS lock, PLL lock, antenna OK
//   - mode == "PLL"
//   - output 1 enabled
//   - frequency is the one this receiver takes (gpsdoExpectedFrequencyHz)
func gpsdoFullyOperational(snapshot *GPSDOSnapshot) bool {
	if snapshot == nil || snapshot.Device == "" || snapshot.DeviceStatus == nil {
		return false
	}
	ds := snapshot.DeviceStatus
	return ds.GPSLock && ds.PLLLock && ds.AntennaOK &&
		ds.Mode == gpsdoExpectedMode && ds.Output1Enabled &&
		ds.FrequencyHz == gpsdoExpectedFrequencyHz()
}

// ---------------------------------------------------------------------------
// GPSDOMonitor — background cache for /api/description
// ---------------------------------------------------------------------------

// GPSDOMonitor polls the leobodnar container every second and caches the
// last snapshot.  handleDescription reads from this cache so that the public
// /api/description endpoint incurs zero added latency from the GPSDO fetch.
// Errors are only logged on state transitions (first failure / first recovery)
// to avoid log spam when the container is unreachable.
type GPSDOMonitor struct {
	config *Config

	mu          sync.RWMutex
	snapshot    *GPSDOSnapshot // nil if last fetch failed
	lastPollErr bool           // true if the previous poll returned an error
	fixCount    uint64         // polls that reported a usable GPS fix, since start
}

// NewGPSDOMonitor creates a new monitor.  Call Start() to begin polling.
func NewGPSDOMonitor(config *Config) *GPSDOMonitor {
	return &GPSDOMonitor{config: config}
}

// Start launches the background polling goroutine.  It performs an initial
// fetch immediately so the cache is warm before the first /api/description
// request arrives.  Polling at 1 s keeps /api/description and the instance
// reporter payload near-real-time on the local Docker network.
func (m *GPSDOMonitor) Start() {
	// Initial fetch (best-effort; errors are logged but not fatal).
	m.poll()

	go func() {
		ticker := time.NewTicker(1 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			m.poll()
		}
	}()
}

func (m *GPSDOMonitor) poll() {
	snapshot, err := fetchGPSDOSnapshot(m.config)

	m.mu.Lock()
	prevErr := m.lastPollErr
	if err != nil {
		// Only log on the first failure (state transition: ok → error)
		if !prevErr {
			log.Printf("GPSDO monitor: leobodnar container unreachable: %v", err)
		}
		m.lastPollErr = true
		m.snapshot = nil
	} else {
		// Log recovery once (state transition: error → ok)
		if prevErr {
			log.Printf("GPSDO monitor: leobodnar container reachable again")
		}
		m.lastPollErr = false
		m.snapshot = snapshot
		if gpsFixUsable(snapshot) {
			m.fixCount++
		}
	}
	m.mu.Unlock()
}

// gpsFixUsable reports whether a snapshot carries a GPS fix good enough to
// stand behind. The receiver reports a fix type of "no fix" until it has one,
// and a fix with no satellites behind it is not a position.
func gpsFixUsable(snapshot *GPSDOSnapshot) bool {
	if snapshot == nil || snapshot.GPS == nil {
		return false
	}
	gps := snapshot.GPS
	if gps.SatsUsed <= 0 {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(gps.Fix)) {
	case "", "no fix", "none", "invalid", "0":
		return false
	}
	return true
}

// FixCount returns how many polls have reported a usable fix since start. The
// monitor polls at 1 Hz, so this is also roughly the number of seconds the
// receiver has held a position -- which is the sense in which a KiwiSDR
// reports its own fix count.
func (m *GPSDOMonitor) FixCount() uint64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.fixCount
}

// GetSnapshot returns the most recently cached snapshot (may be nil if the
// container has never been reachable).
func (m *GPSDOMonitor) GetSnapshot() *GPSDOSnapshot {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.snapshot
}

// DescriptionInfo returns the map to embed under the "gpsdo" key in
// /api/description (and the instance reporter payload), or nil if the device
// is not fully operational.  When nil is returned the caller should omit the
// key entirely.
//
// The map includes device_status fields plus GPS telemetry (UTC time, fix type,
// satellite counts, DOP values) when GPS data is available.
func (m *GPSDOMonitor) DescriptionInfo() map[string]interface{} {
	snapshot := m.GetSnapshot()
	if !gpsdoFullyOperational(snapshot) {
		return nil
	}
	ds := snapshot.DeviceStatus
	info := map[string]interface{}{
		"enabled":         true,
		"gps_lock":        ds.GPSLock,
		"pll_lock":        ds.PLLLock,
		"antenna_ok":      ds.AntennaOK,
		"mode":            ds.Mode,
		"output1_enabled": ds.Output1Enabled,
		"frequency_hz":    ds.FrequencyHz,
	}
	if gps := snapshot.GPS; gps != nil {
		info["utc"] = gps.DatetimeUTC
		info["fix"] = gps.Fix
		info["fix_mode"] = gps.FixMode
		info["sats_used"] = gps.SatsUsed
		info["gps_in_view"] = gps.GPSInView
		info["glo_in_view"] = gps.GLOInView
		info["hdop"] = gps.HDOP
		info["vdop"] = gps.VDOP
		info["pdop"] = gps.PDOP
	}
	return info
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------

// handleGPSDOHealth fetches the leobodnar /json endpoint server-side and returns
// a health payload for the admin monitor tab.
// Enabled is set to true when the leobodnar container reports a non-empty device path
// (e.g. "/dev/hidraw0"), meaning the Leo Bodnar USB HID device is physically present.
// Health criteria: GPS lock, PLL lock, output 1 enabled, and the frequency this
// receiver takes (27 MHz for an RX888, 10 MHz for a Hermes-Lite 2).
func handleGPSDOHealth(w http.ResponseWriter, r *http.Request, config *Config) {
	w.Header().Set("Content-Type", "application/json")

	snapshot, err := fetchGPSDOSnapshot(config)
	if err != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(GPSDOHealthStatus{
			Enabled:     true,
			Healthy:     false,
			Issues:      []string{err.Error()},
			LastChecked: time.Now().UTC().Format(time.RFC3339),
			Receiver:    gpsdoReceiverPreset(),
			Presets:     gpsdoPresets,
		})
		return
	}

	issues := []string{}

	if snapshot.DeviceStatus == nil {
		issues = append(issues, "HID device not available (no device_status)")
	} else {
		ds := snapshot.DeviceStatus
		if !ds.GPSLock {
			issues = append(issues, "GPS not locked")
		}
		if !ds.PLLLock {
			issues = append(issues, "PLL not locked")
		}
		if !ds.AntennaOK {
			issues = append(issues, "Antenna fault detected")
		}
		if !ds.Output1Enabled {
			issues = append(issues, "Output 1 is disabled")
		}
		if issue := gpsdoFrequencyIssue(ds); issue != "" {
			issues = append(issues, issue)
		}
	}

	if snapshot.GPS == nil {
		issues = append(issues, "No GPS data available")
	}

	// The device is considered "enabled" (present) when the leobodnar container
	// reports a non-empty device path (e.g. "/dev/hidraw0"), indicating the USB
	// HID device is connected.
	devicePresent := snapshot.Device != ""
	healthy := devicePresent && len(issues) == 0

	status := GPSDOHealthStatus{
		Enabled:      devicePresent,
		Healthy:      healthy,
		Issues:       issues,
		Device:       snapshot.Device,
		Serial:       snapshot.Serial,
		DeviceStatus: snapshot.DeviceStatus,
		GPS:          snapshot.GPS,
		LastChecked:  time.Now().UTC().Format(time.RFC3339),
		Receiver:     gpsdoReceiverPreset(),
		Presets:      gpsdoPresets,
	}

	if !healthy {
		w.WriteHeader(http.StatusServiceUnavailable)
	}
	json.NewEncoder(w).Encode(status)
}
