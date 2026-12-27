package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
)

// The list of approved programs: which User-Agents may use a receiver whose
// owner wants only web browsers and approved apps. It is kept on the verify
// server, so that it can change without an update of the receivers.
//
// This file is the same in ubersdr-aux/verify and in ka9q_ubersdr, so that a
// list which the service accepts means the same to a receiver.
//
// It goes by the name a program gives, which can be anybody's. That keeps out
// what uses its own name, and nothing else.

const (
	programsMaxBytes = 64 << 10
	programsMaxRules = 500
)

// programRule matches a User-Agent when all of its conditions do. Capitals make
// no difference, except to Regex.
type programRule struct {
	Name     string   `json:"name"`               // for people
	Starts   []string `json:"starts,omitempty"`   // it begins with one of these
	Contains []string `json:"contains,omitempty"` // one of these is in it
	Regex    string   `json:"regex,omitempty"`    // for what the others cannot say
	Headers  []string `json:"headers,omitempty"`  // which an allowed program must send too
	Handover bool     `json:"handover,omitempty"` // may have the human check done in another browser

	regex *regexp.Regexp
}

// programList: what a refuse rule matches is refused. Of the rest, the first
// allow rule that matches counts, and what none matches is refused.
type programList struct {
	Refuse []programRule `json:"refuse"`
	Allow  []programRule `json:"allow"`
}

// parsePrograms reads a list, and refuses one that would lock people out. With
// strict, which is for whoever edits it, it also refuses fields it does not know.
// A receiver skips a rule of which it knows no condition, as it may be newer.
func parsePrograms(data []byte, strict bool) (*programList, error) {
	if len(data) > programsMaxBytes {
		return nil, errors.New("too long")
	}
	var l programList
	d := json.NewDecoder(bytes.NewReader(data))
	if strict {
		d.DisallowUnknownFields()
	}
	if err := d.Decode(&l); err != nil {
		return nil, err
	}
	if len(l.Refuse)+len(l.Allow) > programsMaxRules {
		return nil, errors.New("too many rules")
	}
	for _, rules := range []*[]programRule{&l.Refuse, &l.Allow} {
		kept := (*rules)[:0]
		for _, r := range *rules {
			known, err := r.prepare()
			if err != nil {
				return nil, fmt.Errorf("rule %q: %w", r.Name, err)
			}
			if known {
				kept = append(kept, r)
			} else if strict {
				return nil, fmt.Errorf("rule %q has no condition", r.Name)
			}
		}
		*rules = kept
	}
	for _, ua := range programSamples {
		if _, why := l.find(ua, nil); why != "" {
			return nil, fmt.Errorf("it would keep out %q: %s", ua, why)
		}
	}
	if _, why := l.find("", nil); why == "" {
		return nil, errors.New("it would let in programs that give no name")
	}
	return &l, nil
}

func (r *programRule) prepare() (known bool, err error) {
	if r.Name == "" {
		return false, errors.New("no name")
	}
	for _, list := range [][]string{r.Starts, r.Contains} {
		for i, s := range list {
			if s == "" {
				return false, errors.New("empty text")
			}
			list[i] = strings.ToLower(s)
		}
	}
	if r.Regex != "" {
		if r.regex, err = regexp.Compile(r.Regex); err != nil {
			return false, err
		}
	}
	return len(r.Starts)+len(r.Contains) > 0 || r.regex != nil, nil
}

func (r *programRule) matches(ua, lower string) bool {
	any := func(list []string, f func(s, part string) bool) bool {
		for _, s := range list {
			if f(lower, s) {
				return true
			}
		}
		return len(list) == 0
	}
	return any(r.Starts, strings.HasPrefix) && any(r.Contains, strings.Contains) && (r.regex == nil || r.regex.MatchString(ua))
}

// find says by which rule a program is allowed, or else why it is not. Without
// headers it goes by the name alone.
func (l *programList) find(ua string, h http.Header) (rule *programRule, why string) {
	lower := strings.ToLower(ua)
	for i := range l.Refuse {
		if l.Refuse[i].matches(ua, lower) {
			return nil, "refused as: " + l.Refuse[i].Name
		}
	}
	for i := range l.Allow {
		r := &l.Allow[i]
		if !r.matches(ua, lower) {
			continue
		}
		for _, name := range r.Headers {
			if h != nil && h.Get(name) == "" {
				return nil, "it did not send " + name
			}
		}
		return r, ""
	}
	return nil, "not in the list"
}

// programSamples must be allowed by every list.
var programSamples = []string{
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0",
	"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36",
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0",
	"Mozilla/5.0 (Android 13; Mobile; rv:129.0) Gecko/129.0 Firefox/129.0",
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1",
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/159.0.0.0 Mobile/15E148 Safari/604.1",
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15",
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) UberSDR-Desktop/0.9.48 Chrome/132.0.6834.210 Electron/34.5.8 Safari/537.36",
	"Mozilla/5.0 (Linux; Android 16; SM-S908B Build/BP2A.250605.031.A3; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.8127.92 Mobile Safari/537.36 UberSDR-Android/0.7.47",
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) UberSDR-iOS/0.7.47",
	"UberSDR_TUI/1.0",
	"UberSDR-Audio/1.0",
}
