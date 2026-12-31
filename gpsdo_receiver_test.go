package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// withRadiodConf points the GPSDO's receiver lookup at a config holding body
// (or at a missing file when body is nil) for the length of the test.
func withRadiodConf(t *testing.T, body []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "radiod@ubersdr.conf")
	if body != nil {
		if err := os.WriteFile(path, body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	old := gpsdoRadiodConfPath
	gpsdoRadiodConfPath = path
	gpsdoReceiverCache.Lock()
	gpsdoReceiverCache.valid = false
	gpsdoReceiverCache.Unlock()
	t.Cleanup(func() { gpsdoRadiodConfPath = old })
	return path
}

func lockedAt(hz int64) *GPSDOSnapshot {
	return &GPSDOSnapshot{
		Device: "/dev/hidraw0",
		DeviceStatus: &GPSDODeviceStatus{
			GPSLock: true, PLLLock: true, AntennaOK: true,
			Mode: "PLL", Output1Enabled: true, FrequencyHz: hz,
		},
	}
}

func TestGPSDOReceiverFromRadiodConf(t *testing.T) {
	cases := []struct {
		name string
		conf []byte
		want string
		hz   int64
	}{
		{"RX888", []byte("[global]\nhardware = rx888\n[rx888]\nsamprate = 64800000\n"), "rx888", 27_000_000},
		{"Hermes-Lite 2", []byte("[global]\nhardware = hl2\n[hl2]\ndevice = hl2\naddress = 169.254.63.21\n"), "hl2", 10_000_000},
		{"HL2 under another section name", []byte("[global]\nhardware = hf\n[hf]\ndevice = hl2\n"), "hl2", 10_000_000},
		{"Web-888", []byte("[global]\nhardware = web888\n[web888]\ndevice = web888\nsamprate = 64800000\n"), "web888", 10_000_000},
		{"a config naming no hardware", []byte("[global]\nstatus = hf.local\n"), "rx888", 27_000_000},
		{"no config at all", nil, "rx888", 27_000_000},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			withRadiodConf(t, c.conf)
			p := gpsdoReceiverPreset()
			if p.ID != c.want || p.FrequencyHz != c.hz {
				t.Fatalf("got %+v, want %s at %d Hz", p, c.want, c.hz)
			}
			if gpsdoExpectedFrequencyHz() != c.hz {
				t.Fatalf("expected frequency %d, want %d", gpsdoExpectedFrequencyHz(), c.hz)
			}
		})
	}
}

func TestGPSDOHealthFollowsTheReceiver(t *testing.T) {
	withRadiodConf(t, []byte("[global]\nhardware = hl2\n[hl2]\ndevice = hl2\n"))
	if !gpsdoFullyOperational(lockedAt(10_000_000)) {
		t.Fatal("an HL2's GPSDO at 10 MHz is healthy")
	}
	if gpsdoFullyOperational(lockedAt(27_000_000)) {
		t.Fatal("an HL2's GPSDO left at 27 MHz is not")
	}
	issue := gpsdoFrequencyIssue(lockedAt(27_000_000).DeviceStatus)
	if issue != "Frequency is 27 MHz (the Hermes-Lite 2 needs 10 MHz)" {
		t.Fatalf("issue %q", issue)
	}
	if gpsdoFrequencyIssue(lockedAt(10_000_000).DeviceStatus) != "" {
		t.Fatal("no issue at the right frequency")
	}

	withRadiodConf(t, []byte("[global]\nhardware = rx888\n"))
	if !gpsdoFullyOperational(lockedAt(27_000_000)) || gpsdoFullyOperational(lockedAt(10_000_000)) {
		t.Fatal("an RX888 wants 27 MHz and only 27 MHz")
	}
	if got := gpsdoFrequencyIssue(lockedAt(10_000_000).DeviceStatus); !strings.Contains(got, "RX888 Mk II needs 27 MHz") {
		t.Fatalf("issue %q", got)
	}
}

func TestGPSDOReceiverNoticesTheConfigChanging(t *testing.T) {
	path := withRadiodConf(t, []byte("[global]\nhardware = rx888\n"))
	if gpsdoReceiverPreset().ID != "rx888" {
		t.Fatal("starts as an RX888")
	}
	// A different size and a later time, as an edit through the admin page makes.
	if err := os.WriteFile(path, []byte("[global]\nhardware = hl2\n[hl2]\ndevice = hl2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(path, later, later); err != nil {
		t.Fatal(err)
	}
	if gpsdoReceiverPreset().ID != "hl2" {
		t.Fatal("the edit was not seen")
	}
}

func TestGPSDOPresetsOfferEveryReceiver(t *testing.T) {
	if len(gpsdoPresets) != 3 || gpsdoPresets[0].ID != "rx888" || gpsdoPresets[1].ID != "hl2" || gpsdoPresets[2].ID != "web888" {
		t.Fatalf("presets %+v", gpsdoPresets)
	}
	if gpsdoMHz(27_000_000) != "27" || gpsdoMHz(10_000_000) != "10" || gpsdoMHz(10_500_000) != "10.5" {
		t.Fatal("MHz formatting")
	}
}
