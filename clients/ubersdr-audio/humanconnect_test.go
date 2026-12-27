package main

import (
	"sync"
	"testing"
	"time"
)

type humanRun struct {
	mu     sync.Mutex
	states []ConnectionState
	last   string
	pages  []string
}

func startHumanRun(s *humanStub) (*RadioClient, *humanRun) {
	r, c := &humanRun{}, NewRadioClient()
	c.BaseURL = s.URL
	c.OnStateChange = func(st ConnectionState, msg string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.states, r.last = append(r.states, st), msg
	}
	c.OnHumanCheck = func(link string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.pages = append(r.pages, link)
	}
	c.Connect()
	return c, r
}

func (r *humanRun) wait(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		r.mu.Lock()
		done := ok()
		r.mu.Unlock()
		if done {
			return
		}
	}
	t.Fatalf("no %s: states %v, last %q, pages %v", what, r.states, r.last, r.pages)
}

func (r *humanRun) state() ConnectionState { return r.states[len(r.states)-1] }

func TestConnectWaitsForTheHumanCheck(t *testing.T) {
	s := newHumanStub(t)
	c, r := startHumanRun(s)
	r.wait(t, "page", func() bool { return len(r.pages) == 1 && r.pages[0] == s.URL+"/human?c=CHAL-_1" })
	if c.State() != StateConnecting {
		t.Errorf("state %v while waiting", c.State())
	}
	s.set(func() { s.done = true })
	// The stub has no audio socket, so getting as far as dialling it is the yes.
	r.wait(t, "dial", func() bool { return r.state() == StateError })
	if asked, _ := s.counts(); asked != 2 || c.ConnMaxSessionTime() != 900 {
		t.Errorf("/connection asked %d times, limit %d", asked, c.ConnMaxSessionTime())
	}

	_, again := startHumanRun(s) // with the saved pass
	again.wait(t, "second dial", func() bool { return len(again.states) > 1 && again.state() == StateError })
	if len(again.pages) != 0 {
		t.Error("asked again in spite of the pass")
	}
}

// StateError makes the program connect again by itself, which would open one
// page after another.
func TestHumanCheckNotDoneDoesNotTryAgain(t *testing.T) {
	s := newHumanStub(t)
	s.set(func() { s.verify = 410 })
	_, r := startHumanRun(s)
	r.wait(t, "end", func() bool { return len(r.states) > 1 })
	if r.state() != StateDisconnected || r.last != errHumanNotDone.Error() {
		t.Errorf("state %v, %q", r.state(), r.last)
	}

	s.set(func() { s.verify = 0 })
	c, r := startHumanRun(s)
	r.wait(t, "page", func() bool { return len(r.pages) == 1 })
	c.Disconnect()
	r.wait(t, "end", func() bool { return len(r.states) > 1 })
	if r.state() != StateDisconnected || r.last != "" {
		t.Errorf("cancelled: state %v, %q", r.state(), r.last)
	}
}
