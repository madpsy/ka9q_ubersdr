package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// A station's sideband has to survive from the reporter's event to the JSON the
// browser gets: FreeDV 3 is on USB below 10 MHz, and a client that is not told
// tunes to LSB and hears nothing.
func TestFreeDVReporterSideband(t *testing.T) {
	store := NewFreeDVReporterStore()
	c := &FreeDVReporterClient{}
	c.callbacks.OnNewConnection = store.AddOrUpdate
	c.callbacks.OnFrequencyChange = store.UpdateFrequency

	c.handleSocketIOEvent([]byte(`["bulk_update",[["new_connection",{"sid":"a","callsign":"k6aq"}],` +
		`["freq_change",{"sid":"a","freq":7177000,"sideband":"USB"}]]]`))
	u, ok := store.Get("a")
	if !ok || u.FreqHz != 7177000 || u.Sideband != "USB" {
		t.Fatalf("after bulk_update: %+v (found %v)", u, ok)
	}
	if b, _ := json.Marshal(u); !strings.Contains(string(b), `"sideband":"USB"`) {
		t.Errorf("not in the JSON: %s", b)
	}

	// The base record sent again must not lose it.
	c.handleSocketIOEvent([]byte(`["new_connection",{"sid":"a","callsign":"K6AQ"}]`))
	if u, _ = store.Get("a"); u.Sideband != "USB" {
		t.Errorf("lost with a repeated new_connection: %q", u.Sideband)
	}

	// FreeDV 2 does not say, and what is not a sideband is not passed on.
	for payload, want := range map[string]string{
		`{"sid":"a","freq":7177000,"sideband":"lsb"}`:  "LSB",
		`{"sid":"a","freq":7177000}`:                   "",
		`{"sid":"a","freq":7177000,"sideband":null}`:   "",
		`{"sid":"a","freq":7177000,"sideband":"both"}`: "",
	} {
		c.handleSocketIOEvent([]byte(`["freq_change",` + payload + `]`))
		if u, _ = store.Get("a"); u.Sideband != want {
			t.Errorf("%s: sideband %q, want %q", payload, u.Sideband, want)
		}
	}
}
