package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// humanStub answers as a receiver with the check on does.
type humanStub struct {
	*httptest.Server
	mu      sync.Mutex
	done    bool // the check was done in the browser
	off     bool // the operator turned the check off
	verify  int  // answer /api/human/verify with this status instead
	asked   int
	polls   int
	goodFor int // seconds
}

func newHumanStub(t *testing.T) *humanStub {
	t.Helper()
	oldFile, oldMemory, oldEvery := humanPassFile, humanPassMemory, humanPollEvery
	path := filepath.Join(t.TempDir(), "sub", "passes.json")
	humanPassFile = func() (string, error) { return path, nil }
	humanPassMemory, humanPollEvery = map[string]humanPass{}, 5*time.Millisecond
	t.Cleanup(func() { humanPassFile, humanPassMemory, humanPollEvery = oldFile, oldMemory, oldEvery })

	s := &humanStub{goodFor: 3600}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		var in map[string]string
		_ = json.NewDecoder(r.Body).Decode(&in)
		reply := func(code int, v any) { w.WriteHeader(code); _ = json.NewEncoder(w).Encode(v) }
		switch r.URL.Path {
		case "/connection":
			s.asked++
			if s.off || in["human_pass"] == "PASS" {
				reply(200, map[string]any{"allowed": true, "max_session_time": 900})
				return
			}
			reply(403, map[string]any{"allowed": false, "code": "human_check_required", "reason": "This receiver needs a human check.",
				"human_challenge": map[string]any{"secret": "SECRET", "challenge": "CHAL-_1", "embed_url": "x", "origin": "y", "expires_in": 3600}})
		case "/api/human/verify":
			s.polls++
			switch {
			case in["secret"] != "SECRET":
				reply(400, map[string]string{"error": "bad_secret"})
			case s.verify != 0:
				reply(s.verify, map[string]string{"error": "x"})
			case s.off:
				reply(200, map[string]bool{"not_needed": true})
			case s.done:
				reply(200, map[string]any{"pass": "PASS", "expires_in": s.goodFor})
			default:
				reply(202, map[string]bool{"pending": true})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *humanStub) set(f func()) { s.mu.Lock(); defer s.mu.Unlock(); f() }

func (s *humanStub) counts() (asked, polls int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.asked, s.polls
}

func (s *humanStub) check() *humanCheckError {
	return &humanCheckError{base: s.URL, humanChallenge: humanChallenge{"SECRET", "CHAL-_1"}}
}

func TestHumanCheckWait(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	t.Run("done", func(t *testing.T) {
		s := newHumanStub(t)
		s.set(func() { s.verify = 503 }) // a receiver that is busy for a moment is asked again
		go func() {
			time.Sleep(30 * time.Millisecond)
			s.set(func() { s.verify = 0 })
			time.Sleep(30 * time.Millisecond)
			s.set(func() { s.done = true })
		}()
		if err := s.check().Wait(ctx, s.Client(), "test"); err != nil {
			t.Fatal(err)
		}
		if _, polls := s.counts(); polls < 3 {
			t.Errorf("it was over after %d polls", polls)
		}
		if got := humanPassFor(strings.ToUpper(s.URL)); got != "PASS" {
			t.Errorf("saved pass %q", got)
		}
		humanPassMemory = map[string]humanPass{} // as after a restart
		if got := humanPassFor(s.URL); got != "PASS" {
			t.Errorf("pass %q after a restart", got)
		}
		path, _ := humanPassFile()
		if fi, err := os.Stat(path); err != nil || fi.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/' {
			t.Errorf("pass file: %v %v", fi.Mode(), err)
		}
	})
	t.Run("no longer needed", func(t *testing.T) {
		s := newHumanStub(t)
		s.set(func() { s.off = true })
		if err := s.check().Wait(ctx, s.Client(), "test"); err != nil || humanPassFor(s.URL) != "" {
			t.Errorf("err %v, pass %q", err, humanPassFor(s.URL))
		}
	})
	for code, want := range map[int]error{410: errHumanNotDone, 400: nil, 403: nil, 404: nil} {
		s := newHumanStub(t)
		s.set(func() { s.verify = code })
		if err := s.check().Wait(ctx, s.Client(), "test"); err == nil || want != nil && !errors.Is(err, want) {
			t.Errorf("HTTP %d: err %v", code, err)
		}
	}
	t.Run("cancelled", func(t *testing.T) {
		s := newHumanStub(t)
		short, stop := context.WithTimeout(ctx, 40*time.Millisecond)
		defer stop()
		if err := s.check().Wait(short, s.Client(), "test"); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("err %v", err)
		}
	})
}

func TestHumanPassesRunOutAndDoNotNeedTheFile(t *testing.T) {
	newHumanStub(t)
	saveHumanPass("http://a", "A", time.Hour)
	saveHumanPass("http://b", "B", time.Hour)
	if humanPassFor("http://a") != "A" || humanPassFor("http://b") != "B" || humanPassFor("http://c") != "" {
		t.Error("passes are mixed up")
	}
	saveHumanPass("http://a", "A", -time.Second)
	if got := humanPassFor("http://a"); got != "" {
		t.Errorf("a pass that ran out was offered: %q", got)
	}
	path, _ := humanPassFile()
	if err := os.WriteFile(path, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if humanPassFor("http://b") != "B" {
		t.Error("a broken file lost the pass in memory")
	}
	humanPassFile = func() (string, error) { return "", errors.New("no home") }
	saveHumanPass("http://c", "C", time.Hour)
	if humanPassFor("http://c") != "C" {
		t.Error("without a file the pass is lost at once")
	}
}
