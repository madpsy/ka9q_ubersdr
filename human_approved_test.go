package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

const (
	testChromeUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
	testAppUA    = "Mozilla/5.0 (Linux; Android 16; X; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0 Mobile Safari/537.36 UberSDR-Android/0.7.47"
)

// setApproved changes the settings of the rig.
func (rig *humanRig) setApproved(only bool, also string) {
	cfg := *rig.hc.cfg.Load()
	cfg.ApprovedAppsOnly, cfg.AlsoAllow = only, normaliseAlsoAllow(also)
	rig.hc.cfg.Store(&cfg)
}

func from(ua string, headers ...string) func(*http.Request) {
	return func(r *http.Request) {
		r.Header.Set("User-Agent", ua)
		for _, h := range headers {
			r.Header.Set(h, "x")
		}
	}
}

func TestApprovedAppsOnly(t *testing.T) {
	rig := newHumanRig(t)
	n := 0
	code := func(ip, password, pass string, edit func(*http.Request)) string {
		n++
		status, resp := rig.connect(ip, ConnectionCheckRequest{UserSessionID: humanUUID(n), Password: password, HumanPass: pass}, edit)
		if resp.Allowed != (status == http.StatusOK) || resp.Code == ProgramNotApproved && (resp.HumanChallenge != nil || !strings.Contains(resp.Reason, "approved")) {
			t.Errorf("%d %+v", status, resp)
		}
		return resp.Code
	}
	if got := code(vfoTestIP, "", "", from("python-requests/2.31")); got != HumanCheckRequired {
		t.Errorf("with the setting off: %q", got)
	}
	pass := rig.pass()
	rig.setApproved(true, "")
	for ua, want := range map[string]string{
		"UberSDR_TUI/1.0": HumanCheckRequired, "ubersdr-audio/2": HumanCheckRequired, "hl2trx/0.22.1": HumanCheckRequired, testAppUA: HumanCheckRequired,
		"UberSDR IQ Recorder": HumanCheckRequired, "ubersdrfoo/1": ProgramNotApproved, "hl2trxx": ProgramNotApproved, "python-requests/2.31": ProgramNotApproved,
		"not UberSDR_TUI/1.0": ProgramNotApproved, "Mozilla/5.0 (compatible)": ProgramNotApproved, testChromeUA: ProgramNotApproved, // no Accept-Language
	} {
		if got := code(vfoTestIP, "", "", from(ua)); got != want {
			t.Errorf("%s: %q, want %q", ua, got, want)
		}
	}
	if got := code(vfoTestIP, "", "", from(testChromeUA, "Accept-Language")); got != HumanCheckRequired {
		t.Errorf("a browser: %q", got)
	}
	if got := code(vfoTestIP, "", "", from(strings.Replace(testChromeUA, "Chrome", "HeadlessChrome", 1), "Accept-Language")); got != ProgramNotApproved {
		t.Errorf("an automated browser: %q", got)
	}
	// A pass does not help, and those who are let in anyway still are.
	if got := code(vfoTestIP, "", pass, from("python-requests/2.31")); got != ProgramNotApproved {
		t.Errorf("with a pass: %q", got)
	}
	if got := code(vfoTestIP, "", pass, from("UberSDR_TUI/1.0")); got != "" {
		t.Errorf("approved, with a pass: %q", got)
	}
	if got := code("192.168.1.5", "", "", from("python-requests/2.31")); got != "" {
		t.Errorf("bypassed address: %q", got)
	}
	rig.sm.config.Server.BypassPassword = "sesame"
	if got := code(vfoTestIP, "sesame", "", from("python-requests/2.31")); got != "" {
		t.Errorf("bypass password: %q", got)
	}

	// The owner's own list.
	rig.setApproved(true, " Python-Requests/ , x,,headless ")
	if also := rig.hc.cfg.Load().AlsoAllow; also != "Python-Requests/,headless" {
		t.Errorf("also_allow = %q", also)
	}
	if got := code(vfoTestIP, "", "", from("python-requests/2.31")); got != HumanCheckRequired {
		t.Errorf("approved by the owner: %q", got)
	}

	// Our service being down lets people in without the check, not other programs.
	rig.setApproved(true, "")
	rig.health = ""
	rig.clock = rig.clock.Add(time.Minute)
	if got := code(vfoTestIP, "", "", from("python-requests/2.31")); got != ProgramNotApproved {
		t.Errorf("service down: %q", got)
	}
	if got := code(vfoTestIP, "", "", from("UberSDR_TUI/1.0")); got != "" {
		t.Errorf("service down, approved: %q", got)
	}
	// But it can suspend all of this.
	rig.health = `{"status":"ok","suspend":true}`
	rig.hc.tick(context.Background())
	if got := code(vfoTestIP, "", "", from("python-requests/2.31")); got != "" {
		t.Errorf("suspended: %q", got)
	}

	st := rig.hc.Status(&rig.sm.config.Server).Programs
	if !st.Only || len(st.Allowed) != 4 || st.Since != nil || st.RefusedApps[0].Agent != "python-requests/2.31" || st.RefusedApps[0].Count != 3 || st.RefusedApps[0].Why != "not in the list" {
		t.Errorf("status: %+v", st)
	}
}

func TestRefusedProgramsAreLimited(t *testing.T) {
	rig := newHumanRig(t)
	rig.setApproved(true, "")
	for i := range 3 * humanMaxRefused {
		rig.clock = rig.clock.Add(time.Second)
		r := httptest.NewRequest("POST", "/", nil)
		r.Header.Set("User-Agent", fmt.Sprintf("made up %d%s", i, strings.Repeat("é", 400)))
		if !rig.hc.refuseProgram(r, rig.sm, vfoTestIP, false) {
			t.Fatal("let in")
		}
	}
	st := rig.hc.Status(&rig.sm.config.Server).Programs
	if len(rig.hc.refused) != humanMaxRefused || len(st.RefusedApps) != humanShownRefused || st.RefusedTotal != 3*humanMaxRefused || len(st.RefusedApps[0].Agent) > 400 {
		t.Errorf("%d kept, %d shown, %d in all", len(rig.hc.refused), len(st.RefusedApps), st.RefusedTotal)
	}
}

// Only an approved app may have the check done in another browser.
func TestApprovedHandover(t *testing.T) {
	rig := newHumanRig(t)
	ch := rig.hc.newChallenge(vfoTestIP)
	if rec := humanPost(rig.hc.HandleApprove, vfoTestIP, rig.sign(ch.Challenge), nil); rec.Code != http.StatusOK {
		t.Fatal(rec.Code)
	}
	collect := func(s *HumanStatement, ua string) int {
		return humanPost(rig.hc.HandleVerify, vfoTestIP, map[string]any{"secret": ch.Secret, "statement": s}, from(ua, "Accept-Language")).Code
	}
	if code := collect(nil, testChromeUA); code != http.StatusOK {
		t.Errorf("with the setting off: %d", code)
	}
	rig.setApproved(true, "mine/")
	for ua, want := range map[string]int{testChromeUA: 403, "node": 403, "UberSDR_TUI/1.0": 200, "hl2trx/1": 200, testAppUA: 200, "mine/1": 200} {
		if code := collect(nil, ua); code != want {
			t.Errorf("%s: %d, want %d", ua, code, want)
		}
	}
	if code := collect(rig.sign(ch.Challenge), testChromeUA); code != http.StatusOK {
		t.Errorf("a browser with its own statement: %d", code)
	}
}

// The list comes from the service, and only when there is a new one.
func TestApprovedListIsFetched(t *testing.T) {
	rig := newHumanRig(t)
	rig.setApproved(true, "")
	uuid, _ := humanTestInstance()
	var list, version string
	fetched := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			fmt.Fprintf(w, `{"status":"ok","programs":%q}`, version)
		case "/programs":
			fetched++
			if r.Header.Get("X-Instance-Secret") != uuid {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			fmt.Fprint(w, list)
		default:
			fmt.Fprint(w, "{}")
		}
	}))
	defer srv.Close()
	offer := func(s string) { list = strings.TrimSpace(s); version = programsVersion([]byte(list)) }
	cfg := *rig.hc.cfg.Load()
	cfg.VerifyURL = srv.URL
	rig.hc.Configure(cfg)
	allowed := func(hc *HumanCheck, ua string) bool {
		r := httptest.NewRequest("POST", "/", nil)
		from(ua, "Accept-Language")(r)
		_, why := hc.checkProgram(r)
		return why == ""
	}
	tick := func() { rig.clock = rig.clock.Add(time.Minute); rig.hc.tick(context.Background()) }

	tick() // a service that keeps no list
	if fetched != 0 || allowed(rig.hc, "newapp/1") || !allowed(rig.hc, testChromeUA) {
		t.Errorf("without a list: fetched %d", fetched)
	}
	good := strings.Replace(string(humanBuiltInPrograms), `"starts": ["hl2trx/"]`, `"starts": ["hl2trx/", "newapp/"], "later": 1`, 1)
	offer(good)
	tick()
	tick()
	if fetched != 1 || !allowed(rig.hc, "NewApp/1") {
		t.Errorf("a new list: fetched %d", fetched)
	}
	since := rig.hc.Status(&rig.sm.config.Server).Programs.Since
	if since == nil {
		t.Error("no time")
	}

	// One that cannot be used, or would lock people out, changes nothing.
	for i, bad := range []string{`{"allow":[]}`, `[1]`, strings.Replace(good, " Safari/", " Safary/", 1), strings.Replace(good, `"HeadlessChrome/"`, `"Mozilla"`, 1),
		strings.Replace(good, `"hl2trx/", `, `"", `, 1), strings.Replace(good, `"later": 1`, `"regex": "("`, 1), strings.Replace(good, "{", "{"+strings.Repeat(" ", programsMaxBytes), 1)} {
		offer(bad)
		before, kept := fetched, rig.hc.programs.version
		tick()
		tick()
		if fetched != before+1 || rig.hc.programs.version != kept || !allowed(rig.hc, "newapp/1") || !allowed(rig.hc, testChromeUA) || !allowed(rig.hc, "hl2trx/1") {
			t.Errorf("bad list %d: fetched %d times", i, fetched-before)
		}
	}

	// It is still there after a restart, with the service down, but is not used
	// for another service.
	hc, err := NewHumanCheck(cfg, rig.hc.keyPath, humanTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	if !allowed(hc, "newapp/1") {
		t.Error("lost in a restart")
	}
	if fi, err := os.Stat(hc.programsPath()); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("%v %v", fi, err)
	}
	other := cfg
	other.VerifyURL = humanVerifyURL
	hc.Configure(other)
	if allowed(hc, "newapp/1") {
		t.Error("uses the list of another service")
	}
	if data, _ := os.ReadFile(hc.programsPath()); strings.Contains(string(data), uuid) {
		t.Error("the private UUID is in the file")
	}
}

// The same cases are tried in ubersdr-aux/verify, and the files are the same.
func TestProgramList(t *testing.T) {
	list, err := parsePrograms(humanBuiltInPrograms, true)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(list)
	if again, err := parsePrograms(b, true); err != nil || len(again.Allow) != len(list.Allow) {
		t.Errorf("written and read again: %v", err)
	}
	if v := programsVersion([]byte("a list")); v != "34d4e6513a0aa377" {
		t.Errorf("version %s differs from the one in ubersdr-aux/verify", v)
	}
	regex, err := parsePrograms([]byte(strings.Replace(string(humanBuiltInPrograms), `{"name": "hl2trx"`, `{"name":"only newer receivers know","sings":["la"]},{"name":"r","regex":"^Tool/[2-9]","contains":["(x)"]},{"name": "hl2trx"`, 1)), false)
	if err != nil {
		t.Fatal(err)
	}
	for ua, want := range map[string]bool{"Tool/2 (X)": true, "Tool/1 (x)": false, "Tool/2": false, "tool/2 (x)": false, "la": false} {
		if _, why := regex.find(ua, nil); (why == "") != want {
			t.Errorf("%s: %q", ua, why)
		}
	}
}
