package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func freshBypassGuessLimit(t *testing.T) *time.Time {
	t.Helper()
	old := bypassGuessLimit
	now := time.Now()
	bypassGuessLimit = newBypassGuessLimiter()
	bypassGuessLimit.now = func() time.Time { return now }
	t.Cleanup(func() { bypassGuessLimit = old })
	return &now
}

func TestBypassPasswordGuessLimit(t *testing.T) {
	now := freshBypassGuessLimit(t)
	sc := &ServerConfig{BypassPassword: "right"}
	const ip = "203.0.113.5"

	// One wrong password, however often it is retried, is one guess.
	for i := 0; i < 100; i++ {
		if got := sc.CheckBypassPassword(ip, "stale"); got != bypassPasswordWrong {
			t.Fatalf("retry %d = %v, want wrong", i, got)
		}
	}
	if got := sc.CheckBypassPassword(ip, "right"); got != bypassPasswordOK {
		t.Fatalf("right password = %v after a stale one", got)
	}
	for i := 1; i < bypassGuessMax; i++ {
		if got := sc.CheckBypassPassword(ip, fmt.Sprint("guess", i)); got != bypassPasswordWrong {
			t.Fatalf("guess %d = %v, want wrong", i, got)
		}
	}
	if got := sc.CheckBypassPassword(ip, "right"); got != bypassPasswordLocked {
		t.Fatalf("right password while locked = %v, want locked", got)
	}
	if sc.VettedBypassPassword(ip, "right") != "" {
		t.Error("password passed on while locked")
	}
	// Sessions that are already in keep their bypass.
	if !sc.IsIPTimeoutBypassed(ip, "right") {
		t.Error("an admitted session lost its bypass")
	}
	if got := sc.CheckBypassPassword("203.0.113.6", "right"); got != bypassPasswordOK {
		t.Errorf("another address = %v, want ok", got)
	}
	*now = now.Add(bypassGuessWindow)
	if got := sc.CheckBypassPassword(ip, "right"); got != bypassPasswordOK {
		t.Errorf("right password after the window = %v, want ok", got)
	}
}

func TestBypassPasswordGuessLimitIPv6AndUnset(t *testing.T) {
	freshBypassGuessLimit(t)
	sc := &ServerConfig{BypassPassword: "right"}
	for i := 0; i < bypassGuessMax; i++ {
		sc.CheckBypassPassword(fmt.Sprintf("2001:db8::%x", i+1), fmt.Sprint("guess", i))
	}
	if got := sc.CheckBypassPassword("2001:db8::ffff", "right"); got != bypassPasswordLocked {
		t.Errorf("same /64 = %v, want locked", got)
	}
	if got := sc.CheckBypassPassword("2001:db8:0:1::1", "right"); got != bypassPasswordOK {
		t.Errorf("another /64 = %v, want ok", got)
	}
	if got := (&ServerConfig{}).CheckBypassPassword("203.0.113.7", "anything"); got != bypassPasswordNone {
		t.Errorf("no password configured = %v, want none", got)
	}
}

func TestBypassPasswordParallelGuesses(t *testing.T) {
	freshBypassGuessLimit(t)
	sc := &ServerConfig{BypassPassword: "right"}
	var mu sync.Mutex
	var wg sync.WaitGroup
	answered := 0
	for i := 0; i < 500; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if sc.CheckBypassPassword("203.0.113.8", fmt.Sprint("guess", i)) == bypassPasswordWrong {
				mu.Lock()
				answered++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if answered != bypassGuessMax {
		t.Errorf("%d parallel guesses answered, want %d", answered, bypassGuessMax)
	}
}

func TestConnectionCheckLimitsPasswordGuesses(t *testing.T) {
	freshBypassGuessLimit(t)
	sm := newVFOTestManager(t, 1)
	bans := NewIPBanManager(filepath.Join(t.TempDir(), "bans.json"))
	limiter := NewConnectionRateLimiter(1000)
	check := func(password string) (int, string) {
		body, _ := json.Marshal(ConnectionCheckRequest{UserSessionID: vfoTestUser, Password: password})
		req := httptest.NewRequest(http.MethodPost, "/connection", bytes.NewReader(body))
		req.RemoteAddr = vfoTestIP + ":40000"
		rec := httptest.NewRecorder()
		handleConnectionCheck(rec, req, sm, bans, limiter)
		return rec.Code, rec.Body.String()
	}
	for i := 0; i < bypassGuessMax; i++ {
		if code, body := check(fmt.Sprint("guess", i)); code != http.StatusForbidden || !strings.Contains(body, "Invalid bypass password") {
			t.Fatalf("guess %d: %d %s", i, code, body)
		}
	}
	if code, body := check(vfoTestPW); code != http.StatusTooManyRequests {
		t.Errorf("right password while locked: %d %s, want 429", code, body)
	}
	if code, body := check(""); code != http.StatusOK {
		t.Errorf("connecting without a password while locked: %d %s, want 200", code, body)
	}
}
