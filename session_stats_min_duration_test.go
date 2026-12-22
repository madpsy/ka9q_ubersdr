package main

import (
	"testing"
	"time"
)

func TestPublicSessionStatsMinDuration(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	end := time.Date(2026, 6, 29, 12, 0, 0, 0, time.UTC)
	start := end.Add(-publicSessionStatsDays * 24 * time.Hour)

	add := func(id, ip, country, band string, endedAt time.Time, seconds int64) {
		t.Helper()
		ended := endedAt.Unix()
		res, err := mgr.DB().Exec(`INSERT INTO session
			(user_session_id, started_at, ended_at, last_seen, client_ip, country, country_code, latitude, longitude)
			VALUES (?, ?, ?, ?, ?, ?, ?, 1, 2)`, id, ended-seconds, ended, ended, ip, country, country)
		if err != nil {
			t.Fatal(err)
		}
		row, err := res.LastInsertId()
		if err != nil {
			t.Fatal(err)
		}
		if _, err := mgr.DB().Exec(`INSERT INTO session_band (session_id, band) VALUES (?, ?)`, row, band); err != nil {
			t.Fatal(err)
		}
	}
	// The oldest session is a short one: it must still set the averaging span.
	add("a", "192.0.2.1", "AA", "20m", end.Add(-10*24*time.Hour), 59)
	add("b", "192.0.2.2", "BB", "40m", end.Add(-time.Hour), 60)
	add("c", "192.0.2.2", "BB", "40m", end.Add(-time.Hour), 600)
	add("d", "192.0.2.2", "BB", "80m", end.Add(-time.Hour), 5)

	all, err := PublicSessionStatsFromDB(mgr.ReadDB(), start, end, 0)
	if err != nil {
		t.Fatal(err)
	}
	long, err := PublicSessionStatsFromDB(mgr.ReadDB(), start, end, time.Minute)
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		key       string
		all, long int
	}{
		{"total_sessions", 4, 2},
		{"unique_users", 2, 1},
		{"unique_countries", 2, 1},
	} {
		if got := intStat(t, all, c.key); got != c.all {
			t.Errorf("unfiltered %s = %d, want %d", c.key, got, c.all)
		}
		if got := intStat(t, long, c.key); got != c.long {
			t.Errorf("filtered %s = %d, want %d", c.key, got, c.long)
		}
	}

	bands := long["top_bands"].([]map[string]interface{})
	if len(bands) != 1 || bands[0]["name"] != "40m" || bands[0]["sessions"] != 2 {
		t.Errorf("filtered top_bands = %v, want 40m with 2", bands)
	}
	for _, b := range long["duration_buckets"].([]map[string]interface{}) {
		if b["range"] == "0-1min" && b["count"] != 0 {
			t.Errorf("filtered 0-1min bucket = %v, want 0", b["count"])
		}
	}
	// Two sessions ended in the 11:00 hour, over ten observed days.
	if got := long["avg_hourly_activity"].([]float64)[11]; got != 0.2 {
		t.Errorf("filtered hourly average = %v, want 0.2", got)
	}
}

func TestParsePublicMinDuration(t *testing.T) {
	for value, want := range map[string]time.Duration{"": 0, "0": 0, "60": time.Minute, "7200": 2 * time.Hour} {
		if got, ok := parsePublicMinDuration(value); !ok || got != want {
			t.Errorf("parsePublicMinDuration(%q) = %v, %v; want %v, true", value, got, ok, want)
		}
	}
	for _, value := range []string{"61", "-60", "1m", "x"} {
		if got, ok := parsePublicMinDuration(value); ok {
			t.Errorf("parsePublicMinDuration(%q) = %v, want rejection", value, got)
		}
	}
}
