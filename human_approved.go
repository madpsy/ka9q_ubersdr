package main

import (
	"cmp"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// server.human_check.approved_apps_only: programs that are not web browsers or
// approved apps are refused, except for bypassed users. It works with the human
// check on, before the check is offered, and just as well with it off.
//
// The list of approved apps (human_programs.go) comes from the verify service.
// Its /health, which is asked every minute anyway, names the version, and the
// list is fetched when that is new. It is kept beside the key, for the next
// start; before there ever was one, the list built in here is used. Nothing is
// asked for a visitor, and the service being down changes nothing.

// ProgramNotApproved is the code in a /connection refusal of such a program.
const ProgramNotApproved = "program_not_approved"

const (
	humanMaxRefused   = 200 // names of refused programs remembered
	humanShownRefused = 50  // and shown
	humanAlsoMin      = 3   // letters in a name that the owner approves
)

//go:embed human_programs.json
var humanBuiltInPrograms []byte

// humanPrograms is the list in use.
type humanPrograms struct {
	list    *programList
	version string
	since   time.Time // when it came; zero for the built-in one
	bad     string    // a version that could not be used, not to be fetched again
	wanted  string    // the version that the service has; "" if it keeps no list
}

// humanRefusal is a program that was refused because it is not approved.
type humanRefusal struct {
	Agent string    `json:"agent"`
	Why   string    `json:"why"`
	Count int64     `json:"count"`
	Last  time.Time `json:"last"`
}

// savedPrograms is the file. A list from another service must not be used.
type savedPrograms struct {
	Service string          `json:"service"`
	Since   time.Time       `json:"since"`
	List    json.RawMessage `json:"list"`
}

// programsVersion must match the one in ubersdr-aux/verify.
func programsVersion(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:8])
}

func builtInHumanPrograms() humanPrograms {
	list, err := parsePrograms(humanBuiltInPrograms, false)
	if err != nil { // a test says that it cannot be
		log.Printf("Human check: built-in list of approved apps: %v", err)
		list = &programList{}
	}
	return humanPrograms{list: list}
}

func (hc *HumanCheck) programsPath() string {
	return filepath.Join(filepath.Dir(hc.keyPath), "human_programs.json")
}

// loadPrograms is the list to start with for a service.
func (hc *HumanCheck) loadPrograms(service string) humanPrograms {
	p := builtInHumanPrograms()
	data, err := os.ReadFile(hc.programsPath())
	if err != nil {
		return p
	}
	var saved savedPrograms
	if err := json.Unmarshal(data, &saved); err != nil || saved.Service != service {
		return p
	}
	if list, err := parsePrograms(saved.List, false); err == nil {
		p.list, p.version, p.since = list, programsVersion(saved.List), saved.Since
	}
	return p
}

// refreshPrograms fetches the list if the service has said that it is a new one.
func (hc *HumanCheck) refreshPrograms(ctx context.Context) {
	uuid, _ := hc.instance()
	service := hc.verifyURL()
	hc.mu.Lock()
	p := hc.programs
	known := uuid != "" && !hc.unregistered && hc.failing.IsZero()
	hc.mu.Unlock()
	if !known || p.wanted == "" || p.wanted == p.version || p.wanted == p.bad {
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, service+"/programs", nil)
	if err != nil {
		return
	}
	req.Header.Set("X-Instance-Secret", uuid)
	var body json.RawMessage
	if err := hc.do(req, &body); err != nil {
		if ctx.Err() == nil {
			log.Printf("Human check: could not fetch the list of approved apps: %v", err)
		}
		return // again in a minute
	}
	version := programsVersion(body)
	list, err := parsePrograms(body, false)

	hc.mu.Lock()
	defer hc.mu.Unlock()
	if hc.verifyURL() != service {
		return // changed meanwhile
	}
	if err != nil {
		hc.programs.bad = version
		log.Printf("Human check: keeping the list of approved apps we have, as the new one cannot be used: %v", err)
		return
	}
	hc.programs.list, hc.programs.version, hc.programs.since = list, version, hc.now()
	log.Printf("Human check: new list of approved apps (%s)", version)
	data, err := json.Marshal(savedPrograms{service, hc.programs.since, body})
	if err == nil {
		err = atomicWriteFile(hc.programsPath(), data)
	}
	if err != nil {
		log.Printf("Human check: could not save the list of approved apps: %v", err)
	}
}

// ApprovedAppsOnly says whether only browsers and approved apps are let in now.
// The service can suspend that, as it can the check.
func (hc *HumanCheck) ApprovedAppsOnly() bool {
	if hc == nil || !hc.cfg.Load().ApprovedAppsOnly {
		return false
	}
	hc.mu.Lock()
	defer hc.mu.Unlock()
	return !hc.suspended
}

// checkProgram says whether a program may use this receiver, whether it may have the
// check done in another browser, and why not. The owner's own list comes first.
func (hc *HumanCheck) checkProgram(r *http.Request) (handover bool, why string) {
	ua := r.UserAgent()
	for name := range strings.SplitSeq(hc.cfg.Load().AlsoAllow, ",") {
		if name != "" && len(ua) >= len(name) && strings.EqualFold(ua[:len(name)], name) {
			return true, ""
		}
	}
	hc.mu.Lock()
	list := hc.programs.list
	hc.mu.Unlock()
	rule, why := list.find(ua, r.Header)
	return rule != nil && rule.Handover, why
}

// refuseProgram decides for /connection, before the check is offered. Bypassed
// users may use what they like.
func (hc *HumanCheck) refuseProgram(r *http.Request, sm *SessionManager, clientIP string, passwordOK bool) bool {
	if passwordOK || !hc.ApprovedAppsOnly() || sm.humanBypassed(r, clientIP) {
		return false
	}
	_, why := hc.checkProgram(r)
	if why == "" {
		return false
	}
	agent := strings.ToValidUTF8(r.UserAgent()[:min(len(r.UserAgent()), 400)], "")
	hc.mu.Lock()
	defer hc.mu.Unlock()
	hc.refusedTotal++
	e := hc.refused[agent]
	if e == nil {
		if hc.refused == nil {
			hc.refused = make(map[string]*humanRefusal)
		}
		if len(hc.refused) >= humanMaxRefused { // forget the one not seen for longest
			var oldest *humanRefusal
			for _, o := range hc.refused {
				if oldest == nil || o.Last.Before(oldest.Last) {
					oldest = o
				}
			}
			delete(hc.refused, oldest.Agent)
		}
		e = &humanRefusal{Agent: agent}
		hc.refused[agent] = e
	}
	e.Count, e.Last, e.Why = e.Count+1, hc.now(), why
	return true
}

// normaliseAlsoAllow tidies the owner's names. A very short one would let nearly
// everything in, and is more likely a slip.
func normaliseAlsoAllow(s string) string {
	var names []string
	for name := range strings.SplitSeq(s, ",") {
		name = strings.TrimSpace(name)
		switch {
		case name == "" || slices.Contains(names, name):
		case len(name) < humanAlsoMin:
			log.Printf("Warning: server.human_check.also_allow: ignoring %q, which is too short", name)
		default:
			names = append(names, name)
		}
	}
	return strings.Join(names, ",")
}

// HumanProgramsStatus is the part of GET /admin/human-check about the list.
type HumanProgramsStatus struct {
	Only         bool           `json:"only"`       // the setting
	AlsoAllow    string         `json:"also_allow"` // the owner's names, with commas
	Allowed      []string       `json:"allowed"`    // names of the rules
	Refused      []string       `json:"refused"`
	Since        *time.Time     `json:"since,omitempty"` // when the list came; missing for the built-in one
	RefusedTotal int64          `json:"refused_total"`   // connections, since the server started
	RefusedApps  []humanRefusal `json:"refused_apps"`    // most often first
}

func (hc *HumanCheck) programsStatusLocked(cfg *HumanCheckConfig) *HumanProgramsStatus {
	st := &HumanProgramsStatus{Only: cfg.ApprovedAppsOnly, AlsoAllow: cfg.AlsoAllow, Allowed: []string{}, Refused: []string{},
		RefusedTotal: hc.refusedTotal, RefusedApps: []humanRefusal{}}
	if l := hc.programs.list; l != nil {
		for _, r := range l.Allow {
			st.Allowed = append(st.Allowed, r.Name)
		}
		for _, r := range l.Refuse {
			st.Refused = append(st.Refused, r.Name)
		}
	}
	if t := hc.programs.since; !t.IsZero() {
		st.Since = &t
	}
	for _, e := range hc.refused {
		st.RefusedApps = append(st.RefusedApps, *e)
	}
	slices.SortFunc(st.RefusedApps, func(a, b humanRefusal) int {
		return cmp.Or(cmp.Compare(b.Count, a.Count), strings.Compare(a.Agent, b.Agent))
	})
	st.RefusedApps = st.RefusedApps[:min(len(st.RefusedApps), humanShownRefused)]
	return st
}

const programNotApprovedReason = "This receiver only accepts web browsers and approved apps."
