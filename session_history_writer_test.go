package main

import (
	"fmt"
	"reflect"
	"testing"
	"time"
)

// The point of the schema: a session is one row that gets updated, not a growing
// pile of rows. These tests pin that down, because it is exactly what regressed
// into the old design — every event re-serialising the whole active set.

func countRows(t *testing.T, mgr *DBManager, query string) int {
	t.Helper()
	var n int
	if err := mgr.ReadDB().QueryRow(query).Scan(&n); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	return n
}

func TestSessionIsOneRowUpdatedInPlace(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	writer := newSessionHistoryWriter(mgr.DB(), nil)

	base := time.Date(2026, 9, 4, 12, 0, 0, 0, time.UTC)
	entry := SessionActivityEntry{
		UserSessionID: "user-1",
		ClientIP:      "198.51.100.7",
		AuthMethod:    "",
		SessionTypes:  []string{"audio"},
		Bands:         []string{"20m"},
		Modes:         []string{"usb"},
		UserAgent:     "Mozilla/5.0 (X11; Linux x86_64) Chrome/128.0.0.0 Safari/537.36",
		Country:       "United Kingdom",
		CountryCode:   "GB",
		Protocol:      "native",
		CreatedAt:     base,
		FirstSeen:     base,
	}

	// Session starts.
	writer.recordActive(entry, base.Unix())

	// The listener retunes to 40m and switches mode, then adds a spectrum view.
	// Under the old design each of these produced another copy of every active
	// session; here they refine the row that already exists.
	retuned := entry
	retuned.Bands = []string{"20m", "40m"}
	retuned.Modes = []string{"usb", "lsb"}
	retuned.SessionTypes = []string{"audio", "spectrum"}
	writer.recordActive(retuned, base.Add(5*time.Minute).Unix())

	// Twenty heartbeats, as a session lasting over an hour and a half would see.
	for i := 0; i < 20; i++ {
		ts := base.Add(time.Duration(10+i*5) * time.Minute)
		writer.touchOpenSessions(ts.Unix())
		writer.recordActive(retuned, ts.Unix())
	}

	// Session ends, carrying one last band.
	endedAt := base.Add(2 * time.Hour)
	writer.closeSession("user-1", map[string]bool{"15m": true}, map[string]bool{"cwu": true}, endedAt.Unix())

	if n := countRows(t, mgr, `SELECT COUNT(*) FROM session`); n != 1 {
		t.Errorf("session rows = %d, want 1 — a session must be one row updated in place", n)
	}
	if n := countRows(t, mgr, `SELECT COUNT(*) FROM user_agent`); n != 1 {
		t.Errorf("user_agent rows = %d, want 1 — the agent is interned, not repeated", n)
	}

	// One row per distinct band and mode, regardless of how often they were seen.
	if n := countRows(t, mgr, `SELECT COUNT(*) FROM session_band`); n != 3 {
		t.Errorf("session_band rows = %d, want 3 (20m, 40m, 15m)", n)
	}
	if n := countRows(t, mgr, `SELECT COUNT(*) FROM session_mode`); n != 3 {
		t.Errorf("session_mode rows = %d, want 3 (usb, lsb, cwu)", n)
	}

	var startedAt, endedAtStored int64
	var hasAudio, hasSpectrum bool
	if err := mgr.ReadDB().QueryRow(
		`SELECT started_at, ended_at, has_audio, has_spectrum FROM session WHERE user_session_id = ?`, "user-1",
	).Scan(&startedAt, &endedAtStored, &hasAudio, &hasSpectrum); err != nil {
		t.Fatalf("read session: %v", err)
	}
	if startedAt != base.Unix() {
		t.Errorf("started_at = %d, want %d — the start must survive every update", startedAt, base.Unix())
	}
	if endedAtStored != endedAt.Unix() {
		t.Errorf("ended_at = %d, want %d", endedAtStored, endedAt.Unix())
	}
	if !hasAudio || !hasSpectrum {
		t.Errorf("session types = audio:%v spectrum:%v, want both — the flags accumulate", hasAudio, hasSpectrum)
	}
}

// Row count must track the number of sessions, not the number of events.
func TestSessionRowsTrackSessionsNotEvents(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	writer := newSessionHistoryWriter(mgr.DB(), nil)

	base := time.Date(2026, 9, 4, 12, 0, 0, 0, time.UTC)
	const sessions, eventsPerSession = 5, 50

	for i := 0; i < sessions; i++ {
		id := string(rune('a' + i))
		for e := 0; e < eventsPerSession; e++ {
			writer.recordActive(SessionActivityEntry{
				UserSessionID: "user-" + id,
				ClientIP:      "198.51.100." + id,
				SessionTypes:  []string{"audio"},
				Bands:         []string{"20m"},
				Modes:         []string{"usb"},
				CreatedAt:     base,
				FirstSeen:     base,
			}, base.Add(time.Duration(e)*time.Minute).Unix())
		}
	}

	if n := countRows(t, mgr, `SELECT COUNT(*) FROM session`); n != sessions {
		t.Errorf("session rows = %d after %d events across %d sessions, want %d",
			n, sessions*eventsPerSession, sessions, sessions)
	}
	if n := countRows(t, mgr, `SELECT COUNT(*) FROM session_band`); n != sessions {
		t.Errorf("session_band rows = %d, want %d (one band each, however often it is re-reported)", n, sessions)
	}
}

// A session left open by a crash is closed at the time it was last seen, so it
// still counts and still has a duration.
func TestOpenSessionsSweptOnStartup(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	base := time.Date(2026, 9, 4, 12, 0, 0, 0, time.UTC)

	writer := newSessionHistoryWriter(mgr.DB(), nil)
	writer.recordActive(SessionActivityEntry{
		UserSessionID: "user-crashed",
		ClientIP:      "198.51.100.9",
		SessionTypes:  []string{"audio"},
		CreatedAt:     base,
		FirstSeen:     base,
	}, base.Unix())
	lastSeen := base.Add(30 * time.Minute)
	writer.touchOpenSessions(lastSeen.Unix())

	if n := countRows(t, mgr, `SELECT COUNT(*) FROM session WHERE ended_at IS NULL`); n != 1 {
		t.Fatalf("open sessions = %d, want 1 before the sweep", n)
	}

	// Next process start.
	newSessionHistoryWriter(mgr.DB(), nil).sweepOpenSessions()

	if n := countRows(t, mgr, `SELECT COUNT(*) FROM session WHERE ended_at IS NULL`); n != 0 {
		t.Errorf("open sessions = %d after the sweep, want 0", n)
	}
	var endedAt int64
	if err := mgr.ReadDB().QueryRow(`SELECT ended_at FROM session WHERE user_session_id = ?`, "user-crashed").Scan(&endedAt); err != nil {
		t.Fatalf("read swept session: %v", err)
	}
	if endedAt != lastSeen.Unix() {
		t.Errorf("ended_at = %d, want %d (the last time it was seen)", endedAt, lastSeen.Unix())
	}
}

// ─── the same id coming back ──────────────────────────────────────────────────

var returnBase = time.Date(2026, 12, 29, 9, 0, 0, 0, time.UTC)

func returnAt(minutes float64) time.Time {
	return returnBase.Add(time.Duration(minutes * float64(time.Minute)))
}

// visit is one connection by id. FirstSeen is when the server first met the id,
// which the session manager remembers across disconnects.
func visit(w *sessionHistoryWriter, id, band string, firstSeen, from, to time.Time) {
	w.recordActive(SessionActivityEntry{
		UserSessionID: id, ClientIP: "198.51.100.7", SessionTypes: []string{"audio"},
		Bands: []string{band}, Modes: []string{"usb"}, Protocol: "kiwi",
		CreatedAt: from, FirstSeen: firstSeen,
	}, from.Unix())
	w.closeSession(id, map[string]bool{band: true}, nil, to.Unix())
}

func loadAll(t *testing.T, mgr *DBManager) []SessionHistoryRecord {
	t.Helper()
	recs, err := LoadSessionRecords(mgr.ReadDB(), returnAt(-1e5), returnAt(1e5), nil)
	if err != nil {
		t.Fatal(err)
	}
	return recs
}

func spans(recs []SessionHistoryRecord) []string {
	var out []string
	for _, r := range recs {
		end := "open"
		if r.EndedAt != nil {
			end = r.EndedAt.Format("15:04:05")
		}
		out = append(out, r.StartedAt.Format("15:04:05")+"-"+end)
	}
	return out
}

func TestReturningIDStartsANewRowAfterAGap(t *testing.T) {
	const id = "kiwi-1757000000-198.51.100.7"
	for _, tc := range []struct {
		name string
		gap  float64 // minutes away
		want []string
	}{
		{"blip", 0.5, []string{"09:00:00-09:15:30"}},
		{"exactly the grace", 1, []string{"09:00:00-09:16:00"}},
		{"just past the grace", 61.0 / 60, []string{"09:00:00-09:05:00", "09:06:01-09:16:01"}},
		{"two hours", 120, []string{"09:00:00-09:05:00", "11:05:00-11:15:00"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mgr := newSessionStatsTestDB(t)
			w := newSessionHistoryWriter(mgr.DB(), nil)
			visit(w, id, "20m", returnAt(0), returnAt(0), returnAt(5))
			visit(w, id, "40m", returnAt(0), returnAt(5+tc.gap), returnAt(15+tc.gap))

			recs := loadAll(t, mgr)
			if got := spans(recs); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("sessions = %v, want %v", got, tc.want)
			}
			for _, r := range recs {
				if r.UserSessionID != id {
					t.Errorf("read back id %q, want the client's own %q", r.UserSessionID, id)
				}
			}
			// Bands stay with the visit that was on them.
			if len(recs) == 2 && (!reflect.DeepEqual(recs[0].Bands, []string{"20m"}) || !reflect.DeepEqual(recs[1].Bands, []string{"40m"})) {
				t.Errorf("bands = %v then %v, want [20m] then [40m]", recs[0].Bands, recs[1].Bands)
			}
		})
	}
}

func TestReturningIDManyTimes(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	w := newSessionHistoryWriter(mgr.DB(), nil)
	for i := 0; i < 50; i++ {
		visit(w, "kiwi-1-198.51.100.7", "20m", returnAt(0), returnAt(float64(i*10)), returnAt(float64(i*10+2)))
	}
	recs := loadAll(t, mgr)
	if len(recs) != 50 {
		t.Fatalf("%d sessions, want 50", len(recs))
	}
	for _, r := range recs {
		if d := r.EndedAt.Sub(r.StartedAt); d != 2*time.Minute || r.UserSessionID != "kiwi-1-198.51.100.7" {
			t.Fatalf("session %d: id %q lasting %v, want 2m under the client's id", r.ID, r.UserSessionID, d)
		}
	}
	if n := countRows(t, mgr, `SELECT COUNT(*) FROM session_band`); n != 50 {
		t.Errorf("%d band rows, want one per visit", n)
	}
}

// A client refused for an hour before it got a slot was not connected for it.
func TestSessionStartsWhenConnectedNotWhenFirstSeen(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	visit(newSessionHistoryWriter(mgr.DB(), nil), "kiwi-1-198.51.100.7", "20m", returnAt(0), returnAt(60), returnAt(65))
	if got, want := spans(loadAll(t, mgr)), []string{"10:00:00-10:05:00"}; !reflect.DeepEqual(got, want) {
		t.Errorf("sessions = %v, want %v", got, want)
	}
}

// A connection that outlives the record of its end (the end of the previous one
// was logged late, or a snapshot was taken mid-teardown) carries on in its row.
func TestLateEndDoesNotSplitALiveSession(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	w := newSessionHistoryWriter(mgr.DB(), nil)
	entry := SessionActivityEntry{UserSessionID: "u", ClientIP: "198.51.100.7", CreatedAt: returnAt(1), FirstSeen: returnAt(0)}
	w.recordActive(entry, returnAt(1).Unix())
	w.closeSession("u", nil, nil, returnAt(1.1).Unix())
	w.recordActive(entry, returnAt(6).Unix()) // next snapshot, five minutes on
	if got, want := spans(loadAll(t, mgr)), []string{"09:01:00-open"}; !reflect.DeepEqual(got, want) {
		t.Errorf("sessions = %v, want %v", got, want)
	}
}

func TestReturningIDAcrossARestart(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	first := newSessionHistoryWriter(mgr.DB(), nil)
	first.recordActive(SessionActivityEntry{UserSessionID: "u", ClientIP: "198.51.100.7", CreatedAt: returnAt(0)}, returnAt(0).Unix())
	first.touchOpenSessions(returnAt(10).Unix())
	// The process dies; the client is back twenty minutes later.
	second := newSessionHistoryWriter(mgr.DB(), nil)
	second.sweepOpenSessions()
	visit(second, "u", "20m", returnAt(30), returnAt(30), returnAt(40))
	if got, want := spans(loadAll(t, mgr)), []string{"09:00:00-09:10:00", "09:30:00-09:40:00"}; !reflect.DeepEqual(got, want) {
		t.Errorf("sessions = %v, want %v", got, want)
	}
}

func TestOriginalSessionID(t *testing.T) {
	for _, tc := range []struct {
		id           int64
		stored, want string
	}{
		{7, "abc", "abc"}, {7, "abc#7", "abc"}, {8, "abc#7", "abc#7"}, {7, "abc#17", "abc#17"}, {7, "abc#7#7", "abc#7"},
	} {
		if got := originalSessionID(tc.id, tc.stored); got != tc.want {
			t.Errorf("originalSessionID(%d, %q) = %q, want %q", tc.id, tc.stored, got, tc.want)
		}
	}
}

// What an operator saw: 110 clients taking turns on 30 slots, each keeping its
// id, drawn as nearly all of them connected at once.
func TestActivityChartDoesNotCountTimeAway(t *testing.T) {
	mgr := newSessionStatsTestDB(t)
	w := newSessionHistoryWriter(mgr.DB(), nil)
	const clients, slots, turn = 110, 30, 5 // five minutes on, then to the back of the queue
	for m := 0; m < 240; m += turn {
		for s := 0; s < slots; s++ {
			c := (m/turn*slots + s) % clients
			visit(w, fmt.Sprintf("kiwi-%d-198.51.100.7", c), "20m", returnAt(0),
				returnAt(float64(m)).Add(time.Second), returnAt(float64(m+turn)).Add(-time.Second))
		}
	}
	peak := 0
	for _, b := range SessionBucketsFromRecords(loadAll(t, mgr), returnAt(0), returnAt(240), 1) {
		if n := b["auth_breakdown"].(map[string]int)["regular"]; n > peak {
			peak = n
		}
	}
	if peak != slots {
		t.Errorf("chart peaks at %d, want the %d that were connected", peak, slots)
	}
}
