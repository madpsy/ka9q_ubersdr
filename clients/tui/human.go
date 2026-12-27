package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// The human check that a receiver's operator can ask for. /connection then
// refuses with a challenge, which is answered on the receiver's own page in a web
// browser while this waits to be told so. The receiver hands out a pass, good for
// a day unless the operator says otherwise, and /connection says yes to that.
//
// clients/tui/human.go and clients/ubersdr-audio/human.go are the same file, and
// share the saved passes.

const humanCheckRequired = "human_check_required"

// A challenge is good for an hour.
const humanWait = 55 * time.Minute

var humanPollEvery = 2 * time.Second // shortened by the tests

var errHumanNotDone = errors.New("the human check was not done")

// humanChallenge is what /connection sends along with its refusal.
type humanChallenge struct {
	Secret    string `json:"secret"`
	Challenge string `json:"challenge"`
}

// humanCheckError is a refusal that the check puts right.
type humanCheckError struct {
	base string // the receiver, as scheme://host
	humanChallenge
}

// newHumanCheckError returns nil when the refusal is about something else.
func newHumanCheckError(base, code string, c *humanChallenge) error {
	if code != humanCheckRequired || c == nil || c.Secret == "" || c.Challenge == "" {
		return nil
	}
	return &humanCheckError{base: base, humanChallenge: *c}
}

func (e *humanCheckError) Error() string { return "this receiver needs a human check" }

// PageURL is where to do the check.
func (e *humanCheckError) PageURL() string {
	return e.base + "/human?c=" + url.QueryEscape(e.Challenge)
}

// Wait returns nil once the check has been done and the pass is saved.
func (e *humanCheckError) Wait(ctx context.Context, client *http.Client, userAgent string) error {
	body, _ := json.Marshal(map[string]string{"secret": e.Secret})
	timeout := time.NewTimer(humanWait)
	defer timeout.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timeout.C:
			return errHumanNotDone
		case <-time.After(humanPollEvery):
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.base+"/api/human/verify", bytes.NewReader(body))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", userAgent)
		resp, err := client.Do(req)
		if err != nil {
			continue // it may come back
		}
		var answer struct {
			Pass      string `json:"pass"` // none if it has stopped asking meanwhile
			ExpiresIn int    `json:"expires_in"`
		}
		err = json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&answer)
		resp.Body.Close()
		switch code := resp.StatusCode; {
		case code == http.StatusOK && err == nil:
			if answer.Pass != "" {
				saveHumanPass(e.base, answer.Pass, time.Duration(answer.ExpiresIn)*time.Second)
			}
			return nil
		case code == http.StatusGone:
			return errHumanNotDone
		case code == http.StatusBadRequest, code == http.StatusForbidden, code == http.StatusNotFound:
			return fmt.Errorf("the receiver did not accept the human check (HTTP %d)", code)
		}
	}
}

// --- saved passes ----------------------------------------------------------

type humanPass struct {
	Pass  string    `json:"pass"`
	Until time.Time `json:"until"`
}

var (
	humanPassMu     sync.Mutex
	humanPassMemory = map[string]humanPass{} // for when the file cannot be written

	// humanPassFile is a variable for the tests.
	humanPassFile = func() (string, error) {
		dir, err := os.UserConfigDir()
		return filepath.Join(dir, "ubersdr", "human-passes.json"), err
	}
)

// humanPassesLocked is every pass that is still good, by receiver.
func humanPassesLocked() map[string]humanPass {
	saved := map[string]humanPass{}
	if path, err := humanPassFile(); err == nil {
		if data, err := os.ReadFile(path); err == nil {
			_ = json.Unmarshal(data, &saved)
		}
	}
	passes := map[string]humanPass{}
	for _, from := range []map[string]humanPass{humanPassMemory, saved} {
		for base, p := range from {
			if time.Now().Before(p.Until) && p.Until.After(passes[base].Until) {
				passes[base] = p
			}
		}
	}
	return passes
}

// humanPassFor is the saved pass for a receiver, or "".
func humanPassFor(base string) string {
	humanPassMu.Lock()
	defer humanPassMu.Unlock()
	return humanPassesLocked()[strings.ToLower(base)].Pass
}

func saveHumanPass(base, pass string, life time.Duration) {
	humanPassMu.Lock()
	defer humanPassMu.Unlock()
	base = strings.ToLower(base)
	p := humanPass{pass, time.Now().Add(life)}
	passes := humanPassesLocked()
	passes[base], humanPassMemory[base] = p, p

	path, err := humanPassFile()
	if err != nil || os.MkdirAll(filepath.Dir(path), 0o700) != nil {
		return
	}
	data, _ := json.MarshalIndent(passes, "", "  ")
	tmp, err := os.CreateTemp(filepath.Dir(path), ".human-passes-*") // 0600
	if err != nil {
		return
	}
	_, werr := tmp.Write(data)
	if errors.Join(werr, tmp.Close()) != nil || os.Rename(tmp.Name(), path) != nil {
		os.Remove(tmp.Name())
	}
}
