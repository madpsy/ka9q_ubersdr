package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeFlrig answers the calls FlrigSync makes, and remembers what it was told.
type fakeFlrig struct {
	mu      sync.Mutex
	mode    string
	written []string
}

func (r *fakeFlrig) set(mode string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.mode = mode
}

func (r *fakeFlrig) modesWritten() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.written)
}

func (r *fakeFlrig) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	b, _ := io.ReadAll(req.Body)
	body := string(b)
	r.mu.Lock()
	defer r.mu.Unlock()
	value := "0"
	switch {
	case strings.Contains(body, "rig.get_vfo"):
		value = "14074000"
	case strings.Contains(body, "rig.get_mode"):
		value = r.mode
	case strings.Contains(body, "rig.set_mode"):
		m := regexp.MustCompile(`<param><value>(?:<string>)?([^<]*)`).FindStringSubmatch(body)
		r.mode = m[1]
		r.written = append(r.written, r.mode)
	}
	fmt.Fprintf(w, "<methodResponse><params><param><value><string>%s</string></value></param></params></methodResponse>", value)
}

// newFlrigSync is a FlrigSync connected to a rig on mode, not yet polled, and the
// modes it goes on to tell the receiver.
func newFlrigSync(t *testing.T, direction, mode string) (*FlrigSync, *fakeFlrig, *[]string) {
	t.Helper()
	rig := &fakeFlrig{mode: mode}
	srv := httptest.NewServer(rig)
	t.Cleanup(srv.Close)
	host, portStr, _ := net.SplitHostPort(srv.Listener.Addr().String())
	port, _ := strconv.Atoi(portStr)

	f := NewFlrigSync()
	f.Configure(host, port, direction, true)
	heard := &[]string{}
	f.OnFreqMode = func(_ int, mode string) { *heard = append(*heard, mode) }
	f.tryConnect()
	if !f.IsConnected() {
		t.Fatal("did not connect")
	}
	return f, rig, heard
}

func pollRig(t *testing.T, f *FlrigSync) {
	t.Helper()
	if err := f.poll(); err != nil {
		t.Fatal(err)
	}
}

// push is the receiver saying where it is, with the debounce waited out.
func push(f *FlrigSync, mode string) {
	f.PushSDRState(14074000, mode)
	f.mu.Lock()
	if f.debounceTimer != nil {
		f.debounceTimer.Stop()
	}
	f.mu.Unlock()
	f.flushSDRToRig()
}

// A name that is not known is taken for USB, so a rig in LSB-D had the receiver
// on the wrong sideband.
func TestFlrigDataModesAreFollowed(t *testing.T) {
	f, rig, heard := newFlrigSync(t, "rig-to-sdr", "CW")
	pollRig(t, f) // the first is only a starting point
	for _, c := range []struct{ rig, sdr string }{
		{"LSB-D", "lsb"}, {"USB-D1", "usb"}, {"LSB-D3", "lsb"}, {"AM-D2", "am"}, {"FM-D", "fm"}, {"USB-D", "usb"},
	} {
		rig.set(c.rig)
		pollRig(t, f)
		if n := len(*heard); n == 0 || (*heard)[n-1] != c.sdr {
			t.Errorf("rig in %s: receiver told %v, want %s", c.rig, *heard, c.sdr)
		}
	}
}

// Syncing both ways, the receiver answers every change with its own state. That
// must not come back to the rig as a change of mode.
func TestFlrigEchoLeavesTheRigsMode(t *testing.T) {
	for _, mode := range []string{"USB-D1", "LSB-D", "AM-D", "FM-D2", "RTTY", "NFM"} {
		f, rig, heard := newFlrigSync(t, "both", "CW")
		pollRig(t, f)
		rig.set(mode)
		pollRig(t, f)
		if len(*heard) != 1 {
			t.Fatalf("%s: receiver told %v", mode, *heard)
		}
		push(f, (*heard)[0])
		if w := rig.modesWritten(); len(w) != 0 {
			t.Errorf("rig put in %s was told %v", mode, w)
		}
	}
}

func TestFlrigReceiverLeadsDataModeRig(t *testing.T) {
	f, rig, _ := newFlrigSync(t, "sdr-to-rig", "USB-D1")
	push(f, "usb")
	if w := rig.modesWritten(); len(w) != 0 {
		t.Fatalf("rig in USB-D1 was told %v", w)
	}
	push(f, "lsb")
	push(f, "usb")
	if w := rig.modesWritten(); !slices.Equal(w, []string{"LSB", "USB"}) {
		t.Fatalf("written %v, want LSB then USB", w)
	}
	if time.Since(f.sdrToRigPushTime) > time.Minute {
		t.Error("the cooldown was not started")
	}
}
