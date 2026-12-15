package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Simultaneous spectra: see session_secondary_spectrum.go.  These share their
// manager, listener and helpers with the secondary audio tests, because the
// two are the same idea and the same limit.

func mustPrimarySpectrum(t *testing.T, sm *SessionManager, uuid string) *Session {
	t.Helper()
	s, err := sm.CreateSpectrumSessionWithUserIDAndPassword(vfoTestIP, vfoTestIP, uuid, "")
	if err != nil {
		t.Fatalf("primary spectrum for %s: %v", uuid, err)
	}
	return s
}

func mustSecondarySpectrum(t *testing.T, sm *SessionManager, uuid string, vfo int) *Session {
	t.Helper()
	s, err := sm.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, uuid, "", vfo)
	if err != nil {
		t.Fatalf("secondary spectrum %d for %s: %v", vfo, uuid, err)
	}
	return s
}

func TestSecondarySpectrumRefusedWithoutPrimarySpectrum(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	if _, err := sm.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, vfoTestUser, "", 1); err != errSecondarySpectrumNoPrimary {
		t.Fatalf("secondary spectrum with nothing: err = %v, want errSecondarySpectrumNoPrimary", err)
	}
	if n := sm.GetSessionCount(); n != 0 {
		t.Errorf("a refused secondary spectrum left %d sessions behind", n)
	}
	// Audio is not a primary spectrum: a tile hangs off the main spectrum,
	// which is what the client connects it behind.
	mustPrimary(t, sm, vfoTestUser, 7100000)
	if _, err := sm.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, vfoTestUser, "", 1); err != errSecondarySpectrumNoPrimary {
		t.Errorf("secondary spectrum with only audio: err = %v, want errSecondarySpectrumNoPrimary", err)
	}
	// And a secondary spectrum is not a primary for audio either.
	mustPrimarySpectrum(t, sm, vfoTestUser)
	mustSecondarySpectrum(t, sm, vfoTestUser, 1)
	other := "44444444-4444-4444-8444-444444444444"
	mustPrimarySpectrum(t, sm, other)
	mustSecondarySpectrum(t, sm, other, 1)
	if _, err := sm.CreateSecondaryAudioSession(7100000, "usb", 3000, vfoTestIP, vfoTestIP, other, "", 1); err != errSecondaryNoPrimary {
		t.Errorf("secondary audio with only spectra: err = %v, want errSecondaryNoPrimary", err)
	}
}

func TestSecondarySpectrumNeedsUserSessionID(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	if _, err := sm.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, "", "", 1); err == nil {
		t.Error("a secondary spectrum without a user_session_id was admitted")
	}
	if _, err := sm.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, vfoTestUser, "", 0); err == nil {
		t.Error("CreateSecondarySpectrumSession accepted index 0, which is the primary")
	}
}

func TestSecondarySpectrumSameIndexReplacesOnlyThatIndex(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	p := mustPrimarySpectrum(t, sm, vfoTestUser)
	a1 := mustSecondarySpectrum(t, sm, vfoTestUser, 1)
	a2 := mustSecondarySpectrum(t, sm, vfoTestUser, 2)

	b1 := mustSecondarySpectrum(t, sm, vfoTestUser, 1)

	if sessionAlive(sm, a1.ID) {
		t.Error("the old VFO 1 spectrum survived its replacement")
	}
	for name, s := range map[string]*Session{"primary": p, "VFO 2": a2, "new VFO 1": b1} {
		if !sessionAlive(sm, s.ID) {
			t.Errorf("%s was torn down by a VFO 1 spectrum reconnect", name)
		}
	}
	if got := sm.uuidSpectrumSessions[vfoTestUser]; got != p.ID {
		t.Errorf("uuidSpectrumSessions = %s, want the primary %s", got, p.ID)
	}
	if got := sm.uuidSecondarySpectra[vfoTestUser][1]; got != b1.ID {
		t.Errorf("VFO 1 spectrum is tracked as %s, want %s", got, b1.ID)
	}
	if !b1.IsSecondary || !b1.IsSpectrum || b1.VFO != 1 {
		t.Errorf("secondary flags: IsSecondary=%v IsSpectrum=%v VFO=%d", b1.IsSecondary, b1.IsSpectrum, b1.VFO)
	}
	if p.IsSecondary || p.VFO != 0 {
		t.Errorf("primary flags: IsSecondary=%v VFO=%d", p.IsSecondary, p.VFO)
	}
}

// A primary spectrum reconnect destroys the old primary; that must not
// cascade, or every tile would blink out each time the main spectrum came back.
func TestPrimarySpectrumReconnectKeepsSecondaries(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	old := mustPrimarySpectrum(t, sm, vfoTestUser)
	s1 := mustSecondarySpectrum(t, sm, vfoTestUser, 1)
	s3 := mustSecondarySpectrum(t, sm, vfoTestUser, 3)

	fresh := mustPrimarySpectrum(t, sm, vfoTestUser)

	if sessionAlive(sm, old.ID) {
		t.Error("the old primary spectrum survived the reconnect")
	}
	if !sessionAlive(sm, fresh.ID) || !sessionAlive(sm, s1.ID) || !sessionAlive(sm, s3.ID) {
		t.Fatal("a primary spectrum reconnect took a secondary (or itself) down")
	}
	sm.reapOrphanedSecondarySpectraAt(time.Now().Add(time.Hour))
	if !sessionAlive(sm, s1.ID) || !sessionAlive(sm, s3.ID) {
		t.Error("the orphan reaper took secondary spectra whose UUID has a primary")
	}
}

func TestOrphanedSecondarySpectraReapedAfterGrace(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	p := mustPrimarySpectrum(t, sm, vfoTestUser)
	s1 := mustSecondarySpectrum(t, sm, vfoTestUser, 1)
	s2 := mustSecondarySpectrum(t, sm, vfoTestUser, 2)

	if err := sm.DestroySession(p.ID); err != nil {
		t.Fatal(err)
	}
	if !sessionAlive(sm, s1.ID) || !sessionAlive(sm, s2.ID) {
		t.Fatal("destroying the primary spectrum cascaded; secondaries should wait out the grace")
	}

	now := time.Now()
	sm.reapOrphanedSecondarySpectraAt(now)
	sm.reapOrphanedSecondarySpectraAt(now.Add(secondaryOrphanGrace / 2))
	if !sessionAlive(sm, s1.ID) || !sessionAlive(sm, s2.ID) {
		t.Fatal("secondary spectra reaped inside the grace period")
	}

	sm.reapOrphanedSecondarySpectraAt(now.Add(secondaryOrphanGrace + time.Second))
	if sessionAlive(sm, s1.ID) || sessionAlive(sm, s2.ID) {
		t.Fatal("orphaned secondary spectra outlived the grace period")
	}
	if _, ok := sm.uuidSecondarySpectra[vfoTestUser]; ok {
		t.Error("uuidSecondarySpectra still has an entry for a UUID with no secondary spectra")
	}
	if _, ok := sm.spectrumOrphanSince[vfoTestUser]; ok {
		t.Error("spectrumOrphanSince still has an entry for a UUID with no secondary spectra")
	}
	if n := sm.GetSessionCount(); n != 0 {
		t.Errorf("%d sessions left after the reap", n)
	}
}

func TestSpectrumOrphanClockResetsWhenPrimaryReturns(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	p := mustPrimarySpectrum(t, sm, vfoTestUser)
	s1 := mustSecondarySpectrum(t, sm, vfoTestUser, 1)
	_ = sm.DestroySession(p.ID)

	now := time.Now()
	sm.reapOrphanedSecondarySpectraAt(now)
	mustPrimarySpectrum(t, sm, vfoTestUser)
	sm.reapOrphanedSecondarySpectraAt(now.Add(secondaryOrphanGrace / 2))
	if _, ok := sm.spectrumOrphanSince[vfoTestUser]; ok {
		t.Error("the orphan clock kept running after the primary spectrum came back")
	}
	sm.reapOrphanedSecondarySpectraAt(now.Add(secondaryOrphanGrace + time.Second))
	if !sessionAlive(sm, s1.ID) {
		t.Error("a secondary spectrum was reaped although its primary had returned")
	}
}

// The audio and spectrum orphan reapers look at different primaries: losing
// the audio must not take the tiles, nor losing the main spectrum the audio.
func TestSpectrumAndAudioOrphansAreIndependent(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	pa := mustPrimary(t, sm, vfoTestUser, 7100000)
	a1 := mustSecondary(t, sm, vfoTestUser, 7150000, 1)
	mustPrimarySpectrum(t, sm, vfoTestUser)
	s1 := mustSecondarySpectrum(t, sm, vfoTestUser, 1)

	_ = sm.DestroySession(pa.ID)
	now := time.Now()
	for _, at := range []time.Time{now, now.Add(secondaryOrphanGrace + time.Second)} {
		sm.reapOrphanedSecondariesAt(at)
		sm.reapOrphanedSecondarySpectraAt(at)
	}
	if sessionAlive(sm, a1.ID) {
		t.Error("the audio secondary outlived its primary's grace")
	}
	if !sessionAlive(sm, s1.ID) {
		t.Error("losing the audio primary took a secondary spectrum with it")
	}
}

// Same VFO index, different kinds: tearing one down must leave the other's
// tracking alone.  DestroySession sorts them by flags, and a secondary
// spectrum is both IsSecondary and IsSpectrum.
func TestDestroySecondarySpectrumLeavesAudioTracking(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	pa := mustPrimary(t, sm, vfoTestUser, 7100000)
	a1 := mustSecondary(t, sm, vfoTestUser, 7150000, 1)
	ps := mustPrimarySpectrum(t, sm, vfoTestUser)
	s1 := mustSecondarySpectrum(t, sm, vfoTestUser, 1)

	if err := sm.DestroySession(s1.ID); err != nil {
		t.Fatal(err)
	}
	if got := sm.uuidSecondaryAudio[vfoTestUser][1]; got != a1.ID {
		t.Errorf("destroying the VFO 1 spectrum changed VFO 1 audio tracking to %q", got)
	}
	if got := sm.uuidSpectrumSessions[vfoTestUser]; got != ps.ID {
		t.Errorf("destroying a secondary spectrum changed the primary spectrum to %q", got)
	}
	if got := sm.uuidAudioSessions[vfoTestUser]; got != pa.ID {
		t.Errorf("destroying a secondary spectrum changed the primary audio to %q", got)
	}
	if _, ok := sm.uuidSecondarySpectra[vfoTestUser]; ok {
		t.Error("uuidSecondarySpectra kept an empty entry")
	}

	// And the other way round.
	s1 = mustSecondarySpectrum(t, sm, vfoTestUser, 1)
	if err := sm.DestroySession(a1.ID); err != nil {
		t.Fatal(err)
	}
	if got := sm.uuidSecondarySpectra[vfoTestUser][1]; got != s1.ID {
		t.Errorf("destroying the VFO 1 audio changed VFO 1 spectrum tracking to %q", got)
	}
}

// Secondary spectra are never pinged -- the client pings the main spectrum on
// activity, and nothing else -- so an idle one must not get the UUID kicked.
func TestIdleSweepIgnoresSecondarySpectra(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	p := mustPrimary(t, sm, vfoTestUser, 7100000)
	ps := mustPrimarySpectrum(t, sm, vfoTestUser)
	s1 := mustSecondarySpectrum(t, sm, vfoTestUser, 1)

	stale := time.Now().Add(-10 * time.Minute)
	s1.mu.Lock()
	s1.LastActive = stale
	s1.mu.Unlock()

	sm.cleanupInactiveSessions()
	if sm.IsUUIDKicked(vfoTestUser) {
		t.Fatal("an idle secondary spectrum got its UUID kicked")
	}
	if !sessionAlive(sm, p.ID) || !sessionAlive(sm, ps.ID) || !sessionAlive(sm, s1.ID) {
		t.Fatal("the idle sweep tore down a session it should have skipped")
	}
}

// The primary holds the UUID's slot; tiles are not counted again, against
// either limit, and do not start the spectrum-only eviction clock.
func TestSecondarySpectraDoNotCountAgainstUserLimits(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	sm.config.Server.MaxSessions = 1
	sm.maxSessions = 1
	sm.config.Server.MaxSessionsIP = 1

	mustPrimary(t, sm, vfoTestUser, 7100000)
	mustPrimarySpectrum(t, sm, vfoTestUser)
	for vfo := 1; vfo <= 3; vfo++ {
		mustSecondarySpectrum(t, sm, vfoTestUser, vfo)
	}

	if n := sm.GetNonBypassedUserCount(); n != 1 {
		t.Errorf("non-bypassed users = %d, want 1", n)
	}
	if n := sm.GetUniqueUserCount(); n != 1 {
		t.Errorf("unique users = %d, want 1", n)
	}
	if n := len(sm.ipToUUIDs[vfoTestIP]); n != 1 {
		t.Errorf("UUIDs for the IP = %d, want 1", n)
	}
	if _, ok := sm.uuidAudioLastSeen[vfoTestUser]; ok {
		t.Error("a listener with audio has a spectrum-only eviction clock running")
	}
	other := "22222222-2222-4222-8222-222222222222"
	if _, err := sm.CreateSpectrumSessionWithUserIDAndPassword(vfoTestIP, vfoTestIP, other, ""); err == nil {
		t.Error("a second user's spectrum was admitted past max_sessions=1")
	}
}

// One setting says how many VFOs a listener may have, heard or seen.
func TestSecondarySpectrumIndexLimitIsAudioVFOs(t *testing.T) {
	sm := newVFOTestManager(t, 2)
	mustPrimarySpectrum(t, sm, vfoTestUser)
	mustSecondarySpectrum(t, sm, vfoTestUser, 1)

	_, err := sm.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, vfoTestUser, "", 2)
	if err == nil || err.Error() != "This receiver allows 2 VFOs" {
		t.Fatalf("spectrum vfo 2 of 2: err = %v, want \"This receiver allows 2 VFOs\"", err)
	}

	// A bypassed listener always gets the maximum, whatever audio_vfos says.
	bp := "33333333-3333-4333-8333-333333333333"
	if _, err := sm.CreateSpectrumSessionWithUserIDAndPassword(vfoTestIP, vfoTestIP, bp, vfoTestPW); err != nil {
		t.Fatal(err)
	}
	if _, err := sm.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, bp, vfoTestPW, 3); err != nil {
		t.Errorf("bypassed spectrum vfo 3: %v", err)
	}
	if _, err := sm.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, bp, vfoTestPW, 4); err == nil ||
		err.Error() != "This receiver allows 4 VFOs" {
		t.Errorf("bypassed spectrum vfo 4: err = %v, want \"This receiver allows 4 VFOs\"", err)
	}

	// audio_vfos: 1 turns tiles off as well.
	off := newVFOTestManager(t, 1)
	mustPrimarySpectrum(t, off, vfoTestUser)
	if _, err := off.CreateSecondarySpectrumSession(vfoTestIP, vfoTestIP, vfoTestUser, "", 1); err == nil {
		t.Error("audio_vfos: 1 still admitted a secondary spectrum")
	}
}

// The Kiwi waterfall sync moves "the listener's spectrum", which is the
// primary however many tiles there are.
func TestSpectrumLookupByUserIDFindsPrimary(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	p := mustPrimarySpectrum(t, sm, vfoTestUser)
	secs := []*Session{}
	for vfo := 1; vfo <= 3; vfo++ {
		secs = append(secs, mustSecondarySpectrum(t, sm, vfoTestUser, vfo))
	}
	before := make(map[string]uint64)
	for _, s := range secs {
		before[s.ID] = s.Frequency
	}
	// Map iteration order is random, so ask enough times to have seen a
	// secondary come first had it been eligible.
	p.mu.RLock()
	bw := p.BinBandwidth
	p.mu.RUnlock()
	for i := 0; i < 50; i++ {
		freq := uint64(7000000 + i*1000)
		if !sm.UpdateSpectrumSessionByUserID(vfoTestUser, freq, bw) {
			t.Fatal("UpdateSpectrumSessionByUserID found no spectrum")
		}
	}
	for _, s := range secs {
		s.mu.RLock()
		f := s.Frequency
		s.mu.RUnlock()
		if f != before[s.ID] {
			t.Errorf("the Kiwi sync moved secondary spectrum VFO %d to %d", s.VFO, f)
		}
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.Frequency != 7049000 {
		t.Errorf("primary spectrum at %d, want the last sync's 7049000", p.Frequency)
	}
}

func TestAllowSpectrumVFOHasPerVFOBuckets(t *testing.T) {
	rlm := NewRateLimiterManager(2)
	for i := 0; i < 2; i++ {
		if !rlm.AllowSpectrumVFO(vfoTestUser, 0) {
			t.Fatal("primary spectrum refused inside its budget")
		}
	}
	if rlm.AllowSpectrumVFO(vfoTestUser, 0) {
		t.Fatal("primary spectrum allowed past its budget")
	}
	if rlm.AllowSpectrum(vfoTestUser) {
		t.Error("AllowSpectrum and AllowSpectrumVFO(0) are not the same bucket")
	}
	for vfo := 1; vfo <= 3; vfo++ {
		if !rlm.AllowSpectrumVFO(vfoTestUser, vfo) {
			t.Errorf("spectrum VFO %d refused although only the primary's bucket is spent", vfo)
		}
	}
	// And a spectrum tile does not spend the same VFO's audio budget.
	if !rlm.AllowAudioVFO(vfoTestUser, 1) {
		t.Error("audio VFO 1 refused after only spectrum commands")
	}
}

// End to end through the handler: the vfo parameter, a refusal for a
// malformed one, and a tile admitted behind a live main spectrum.
func TestSpectrumWebSocketVFOParam(t *testing.T) {
	sm := newVFOTestManager(t, 4)
	sm.SetUserAgent(vfoTestUser, "vfo-test")
	h := NewUserSpectrumWebSocketHandler(sm, NewIPBanManager(filepath.Join(t.TempDir(), "bans.json")),
		NewRateLimiterManager(0), NewIPConnectionRateLimiter(0), nil)
	srv := httptest.NewServer(http.HandlerFunc(h.HandleSpectrumWebSocket))
	defer srv.Close()

	url := func(vfo string) string {
		u := "ws" + strings.TrimPrefix(srv.URL, "http") +
			"/?mode=binary8&version=2&user_session_id=" + vfoTestUser
		if vfo != "" {
			u += "&vfo=" + vfo
		}
		return u
	}

	// Malformed: refused before the upgrade, so nothing is created.
	for _, bad := range []string{"x", "-1", "1.5"} {
		_, resp, err := websocket.DefaultDialer.Dial(url(bad), nil)
		if err == nil {
			t.Errorf("vfo=%s: upgraded, want a refusal", bad)
			continue
		}
		if resp == nil || resp.StatusCode != http.StatusBadRequest {
			t.Errorf("vfo=%s: status %v, want 400", bad, resp)
		}
	}
	if n := sm.GetSessionCount(); n != 0 {
		t.Fatalf("malformed vfo values left %d sessions", n)
	}

	// No primary yet: the upgrade happens and the session is refused, so
	// nothing is tracked.
	early, _, err := websocket.DefaultDialer.Dial(url("1"), nil)
	if err != nil {
		t.Fatalf("dial vfo 1 early: %v", err)
	}
	early.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, _ = early.ReadMessage() // the error message
	early.Close()
	sm.mu.RLock()
	_, tracked := sm.uuidSecondarySpectra[vfoTestUser]
	sm.mu.RUnlock()
	if tracked {
		t.Fatal("a tile with no main spectrum was admitted")
	}

	primary, _, err := websocket.DefaultDialer.Dial(url(""), nil)
	if err != nil {
		t.Fatalf("dial primary: %v", err)
	}
	defer primary.Close()
	waitFor(t, "primary spectrum", func() bool {
		sm.mu.RLock()
		defer sm.mu.RUnlock()
		_, ok := sm.uuidSpectrumSessions[vfoTestUser]
		return ok
	})

	tiles := map[int]*websocket.Conn{}
	for _, vfo := range []int{1, 3} {
		c, _, err := websocket.DefaultDialer.Dial(url(strconv.Itoa(vfo)), nil)
		if err != nil {
			t.Fatalf("dial vfo %d: %v", vfo, err)
		}
		defer c.Close()
		tiles[vfo] = c
	}
	waitFor(t, "two tiles", func() bool {
		sm.mu.RLock()
		defer sm.mu.RUnlock()
		return len(sm.uuidSecondarySpectra[vfoTestUser]) == 2
	})
	sm.mu.RLock()
	primaryID := sm.uuidSpectrumSessions[vfoTestUser]
	sm.mu.RUnlock()

	// Closing a tile tears down that tile only.
	tiles[1].Close()
	waitFor(t, "tile 1 gone", func() bool {
		sm.mu.RLock()
		defer sm.mu.RUnlock()
		_, one := sm.uuidSecondarySpectra[vfoTestUser][1]
		_, three := sm.uuidSecondarySpectra[vfoTestUser][3]
		return !one && three
	})
	if !sessionAlive(sm, primaryID) {
		t.Error("closing a tile took the main spectrum down")
	}
}
