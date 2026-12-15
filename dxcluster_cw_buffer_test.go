package main

import (
	"fmt"
	"testing"
)

// The skimmer's buffer keeps the latest maxCWSpots of each mode, so a busy CW
// band does not push the RTTY spots out before the RTTY graph can be sent
// them, and the replay stays in arrival order.
func TestCWSpotBufferPerMode(t *testing.T) {
	h := &DXClusterWebSocketHandler{maxCWSpots: 3}
	spot := func(mode string, n int) map[string]interface{} {
		s := map[string]interface{}{"dx_call": fmt.Sprintf("%s%d", mode, n)}
		if mode != "" {
			s["mode"] = mode
		}
		return s
	}

	h.addCWSpotToBuffer(spot("RTTY", 1))
	h.addCWSpotToBuffer(spot("RTTY", 2))
	for i := 1; i <= 10; i++ {
		h.addCWSpotToBuffer(spot("CW", i))
	}
	// A spot with no mode (an older source) counts as CW.
	h.addCWSpotToBuffer(spot("", 11))

	var got []string
	for _, s := range h.cwSpotBuffer {
		got = append(got, s["dx_call"].(string))
	}
	want := []string{"RTTY1", "RTTY2", "CW9", "CW10", "11"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("buffer = %v, want %v", got, want)
	}

	for i := 3; i <= 5; i++ {
		h.addCWSpotToBuffer(spot("RTTY", i))
	}
	got = got[:0]
	for _, s := range h.cwSpotBuffer {
		got = append(got, s["dx_call"].(string))
	}
	want = []string{"CW9", "CW10", "11", "RTTY3", "RTTY4", "RTTY5"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("buffer = %v, want %v", got, want)
	}
	if h.cwSpotModeCounts["CW"] != 3 || h.cwSpotModeCounts["RTTY"] != 3 {
		t.Fatalf("counts = %v, want CW 3 and RTTY 3", h.cwSpotModeCounts)
	}
}
