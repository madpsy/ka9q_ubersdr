package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

const humanTestUUID = "3f2c1b7e-9d4a-4c55-8e21-0a1b2c3d4e5f"

func humanTestInstance() (string, string) { return humanTestUUID, "M9PSY" }

// humanRig is a receiver with the check on, and a verify service to pass it with.
type humanRig struct {
	t      *testing.T
	sm     *SessionManager
	hc     *HumanCheck
	bans   *IPBanManager
	signer ed25519.PrivateKey
	clock  time.Time
	health string // what the verify service's /health says; "" = broken
}

func newHumanRig(t *testing.T) *humanRig {
	t.Helper()
	freshBypassGuessLimit(t)
	rig := &humanRig{
		t: t, sm: newVFOTestManager(t, 1), clock: time.Now(), health: `{"status":"ok","suspend":false}`,
		bans:   NewIPBanManager(filepath.Join(t.TempDir(), "bans.json")),
		signer: ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32)),
	}
	cfg := &rig.sm.config.Server
	cfg.HumanCheck = HumanCheckConfig{Enabled: true}
	cfg.HumanCheck.normalise()
	cfg.TimeoutBypassIPs = []string{"192.168.0.0/16"}
	if err := cfg.parseTimeoutBypassIPs(); err != nil {
		t.Fatal(err)
	}
	hc, err := NewHumanCheck(cfg.HumanCheck, filepath.Join(t.TempDir(), "key"), humanTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if rig.health == "" {
			http.Error(w, "down", http.StatusBadGateway)
			return
		}
		fmt.Fprint(w, rig.health)
	}))
	t.Cleanup(srv.Close)
	setHumanURL(hc, srv.URL)
	hc.now = func() time.Time { return rig.clock }
	hc.keys = map[string]ed25519.PublicKey{"testkey": rig.signer.Public().(ed25519.PublicKey)}
	rig.hc = hc
	rig.sm.SetHumanCheck(hc)
	return rig
}

func setHumanURL(hc *HumanCheck, u string) {
	cfg := *hc.cfg.Load()
	cfg.VerifyURL = u
	hc.cfg.Store(&cfg)
}

func (rig *humanRig) sign(challenge string) *HumanStatement {
	s := HumanStatement{Version: 1, KeyID: "testkey", Challenge: challenge}
	s.Signature = humanB64.EncodeToString(ed25519.Sign(rig.signer, humanSignedBytes(s)))
	return &s
}

func humanPost(h http.HandlerFunc, ip string, body any, edit func(*http.Request)) *httptest.ResponseRecorder {
	b, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(b))
	req.RemoteAddr = ip + ":40000"
	req.Header.Set("User-Agent", "test")
	if edit != nil {
		edit(req)
	}
	rec := httptest.NewRecorder()
	h(rec, req)
	return rec
}

func (rig *humanRig) connect(ip string, body ConnectionCheckRequest, edit func(*http.Request)) (int, ConnectionCheckResponse) {
	rig.t.Helper()
	rec := humanPost(func(w http.ResponseWriter, r *http.Request) {
		handleConnectionCheck(w, r, rig.sm, rig.bans, NewConnectionRateLimiter(1000))
	}, ip, body, edit)
	var resp ConnectionCheckResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		rig.t.Fatalf("reply %q: %v", rec.Body, err)
	}
	return rec.Code, resp
}

func (rig *humanRig) verify(secret string, s *HumanStatement) (int, string, *http.Cookie) {
	rec := humanPost(rig.hc.HandleVerify, vfoTestIP, map[string]any{"secret": secret, "statement": s}, nil)
	var body struct {
		Pass string `json:"pass"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if c := rec.Result().Cookies(); len(c) > 0 {
		return rec.Code, body.Pass, c[0]
	}
	return rec.Code, body.Pass, nil
}

func (rig *humanRig) pass() string {
	rig.t.Helper()
	c := rig.hc.newChallenge(vfoTestIP)
	code, pass, _ := rig.verify(c.Secret, rig.sign(c.Challenge))
	if code != http.StatusOK || pass == "" {
		rig.t.Fatalf("verify = %d %q", code, pass)
	}
	return pass
}

func (rig *humanRig) listen(uuid string) (*Session, error) {
	return rig.sm.CreateSessionWithBandwidthAndPassword(7100000, "usb", 3000, vfoTestIP, vfoTestIP, uuid, "")
}

func humanUUID(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }

func TestHumanCheckOffChangesNothing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "key")
	hc, err := NewHumanCheck(HumanCheckConfig{}, path, humanTestInstance)
	if err != nil || hc.On() || (*HumanCheck)(nil).On() {
		t.Fatalf("off: %v, on %v", err, hc.On())
	}
	if _, err := os.Stat(path); err == nil {
		t.Error("made a key file with the check off")
	}
	rig := newHumanRig(t)
	rig.sm.SetHumanCheck(hc)
	rec := humanPost(func(w http.ResponseWriter, r *http.Request) {
		handleConnectionCheck(w, r, rig.sm, rig.bans, NewConnectionRateLimiter(1000))
	}, vfoTestIP, ConnectionCheckRequest{UserSessionID: vfoTestUser}, nil)
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "human") || strings.Contains(rec.Body.String(), `"code"`) {
		t.Errorf("reply with the check off: %d %s", rec.Code, rec.Body)
	}
	if _, err := rig.listen(humanUUID(1)); err != nil {
		t.Errorf("session with the check off: %v", err)
	}
	if st := hc.Status(&rig.sm.config.Server); st.Enabled || st.Active {
		t.Errorf("status with the check off: %+v", st)
	}
}

func TestHumanCheckFlow(t *testing.T) {
	rig := newHumanRig(t)
	code, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: vfoTestUser}, nil)
	ch := resp.HumanChallenge
	if code != http.StatusForbidden || resp.Allowed || resp.Code != HumanCheckRequired || ch == nil {
		t.Fatalf("without a pass: %d %+v", code, resp)
	}
	if strings.Contains(strings.ToLower(resp.Reason), "update") || ch.Challenge != humanChallengeFor(ch.Secret) || len(ch.Challenge) != 43 {
		t.Errorf("refusal: %+v %+v", resp, ch)
	}

	// Going round /connection gets nothing.
	if rig.sm.GetUserAgent(vfoTestUser) != "" || rig.sm.HumanAdmitted(vfoTestIP, vfoTestUser) {
		t.Error("a refused id was registered")
	}
	rig.sm.SetUserAgent(vfoTestUser, "test")
	if _, err := rig.listen(vfoTestUser); err != errHumanNotAdmitted {
		t.Errorf("audio for a refused id: %v", err)
	}
	if _, err := rig.listen(""); err != errHumanNotAdmitted {
		t.Errorf("audio with no id: %v", err)
	}
	if _, err := rig.sm.CreateSpectrumSessionWithUserID(vfoTestIP, vfoTestIP, vfoTestUser); err != errHumanNotAdmitted {
		t.Errorf("spectrum for a refused id: %v", err)
	}

	code, pass, cookie := rig.verify(ch.Secret, rig.sign(ch.Challenge))
	if code != http.StatusOK || pass == "" || cookie == nil || cookie.Value != pass || !cookie.HttpOnly {
		t.Fatalf("verify = %d %q %v", code, pass, cookie)
	}
	if _, again, _ := rig.verify(ch.Secret, rig.sign(ch.Challenge)); again != pass {
		t.Error("asking twice gave a second pass")
	}
	if code, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: vfoTestUser, HumanPass: pass}, nil); code != http.StatusOK || !resp.Allowed || resp.HumanChallenge != nil {
		t.Fatalf("with a pass: %d %+v", code, resp)
	}
	if _, err := rig.listen(vfoTestUser); err != nil {
		t.Errorf("audio with a pass: %v", err)
	}
	if _, err := rig.sm.CreateSpectrumSessionWithUserID(vfoTestIP, vfoTestIP, vfoTestUser); err != nil {
		t.Errorf("spectrum with a pass: %v", err)
	}
	if !rig.sm.HumanAdmitted(vfoTestIP, vfoTestUser) {
		t.Error("DX cluster refused with a pass")
	}
	// Another address, as on a phone, and the cookie instead of the body.
	if code, _ := rig.connect("198.51.100.77", ConnectionCheckRequest{UserSessionID: humanUUID(2)}, func(r *http.Request) { r.AddCookie(cookie) }); code != http.StatusOK {
		t.Errorf("with the cookie from another address: %d", code)
	}
}

func TestHumanCheckRefusesBadStatements(t *testing.T) {
	rig := newHumanRig(t)
	c, other := rig.hc.newChallenge(vfoTestIP), rig.hc.newChallenge(vfoTestIP)
	badSig, badKey, badVersion := *rig.sign(c.Challenge), *rig.sign(c.Challenge), *rig.sign(c.Challenge)
	badSig.Signature = rig.sign(other.Challenge).Signature
	badKey.KeyID = "51e2f789a906b289"
	badVersion.Version = 2
	testMode := HumanStatement{Version: 1, KeyID: "testkey", Challenge: c.Challenge}
	testMode.Signature = humanB64.EncodeToString(ed25519.Sign(rig.signer, []byte("ubersdr-human-TEST\n1\ntestkey\n"+c.Challenge)))
	for name, s := range map[string]*HumanStatement{
		"for another challenge": rig.sign(other.Challenge), "signature": &badSig, "key": &badKey,
		"version": &badVersion, "test mode": &testMode, "empty": {},
	} {
		if code, pass, _ := rig.verify(c.Secret, s); code != http.StatusForbidden || pass != "" {
			t.Errorf("%s: %d %q", name, code, pass)
		}
	}
	if code, pass, _ := rig.verify(c.Secret, nil); code != http.StatusAccepted || pass != "" {
		t.Errorf("no statement: %d %q, want 202", code, pass)
	}

	// Secrets this receiver did not make, or made too long ago.
	for _, secret := range []string{"", "x", c.Secret + "A", newHumanRig(t).hc.newChallenge(vfoTestIP).Secret} {
		if code, _, _ := rig.verify(secret, rig.sign(humanChallengeFor(secret))); code != http.StatusBadRequest {
			t.Errorf("secret %q: %d, want 400", secret, code)
		}
	}
	rig.clock = rig.clock.Add(humanSecretLife + 2*time.Second)
	if code, _, _ := rig.verify(c.Secret, rig.sign(c.Challenge)); code != http.StatusGone {
		t.Errorf("old secret: %d, want 410", code)
	}
}

// Signed by sign() in ubersdr-aux/verify, so that the two cannot drift apart.
func TestHumanCheckAcceptsTheServicesFormat(t *testing.T) {
	rig := newHumanRig(t)
	keys, err := parseHumanKeys(map[string]string{"b600306cfa76723f": "GX9rI-FshTLGq8g4-s1ep4m-DHaykgM0A5v6iz02jWE"})
	if err != nil {
		t.Fatal(err)
	}
	rig.hc.keys = keys
	var s HumanStatement
	if err := json.Unmarshal([]byte(`{"v":1,"kid":"b600306cfa76723f","challenge":"sNUcWMi5wfRY-t8Wx9N1Yw71HaTfgZFYk7BcD6Tti8Y","sig":"b5E94InOTkQX-0AjVwjIlFPUWW0z4AspiD2y_SWVruiLXKd4K4x4mBYLZKkJdZOnXIbLVUiCsSe-_mmK2xprDQ"}`), &s); err != nil {
		t.Fatal(err)
	}
	if err := rig.hc.verifyStatement(s); err != nil {
		t.Error(err)
	}
	if _, err := parseHumanKeys(humanVerifyKeys); err != nil {
		t.Errorf("built-in keys: %v", err)
	}
}

func TestHumanCheckPassLife(t *testing.T) {
	rig := newHumanRig(t)
	pass := rig.pass()
	if rig.hc.passID(pass) == "" {
		t.Fatal("new pass refused")
	}
	for i := range pass {
		b := []byte(pass)
		b[i] ^= 1
		if rig.hc.passID(string(b)) != "" && string(b) != pass {
			// The last character carries unused bits, which decode to the same pass.
			if d, _ := humanB64.DecodeString(string(b)); !bytes.Equal(d, func() []byte { p, _ := humanB64.DecodeString(pass); return p }()) {
				t.Fatalf("altered pass accepted at %d", i)
			}
		}
	}
	rig.clock = rig.clock.Add(24 * time.Hour)
	if rig.hc.passID(pass) == "" {
		t.Error("pass refused before pass_hours were up")
	}

	// Somebody listening when it runs out is left alone, including when their
	// connection drops, but only until they have been gone five minutes.
	if code, _ := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: vfoTestUser, HumanPass: pass}, nil); code != http.StatusOK {
		t.Fatal(code)
	}
	rig.clock = rig.clock.Add(2 * time.Hour)
	if rig.hc.passID(pass) != "" {
		t.Error("pass still good after it ran out")
	}
	if code, _ := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: vfoTestUser, HumanPass: pass}, nil); code != http.StatusOK {
		t.Errorf("reconnecting after the pass ran out: %d", code)
	}
	if code, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(1), HumanPass: pass}, nil); resp.Code != HumanCheckRequired {
		t.Errorf("new listener on an old pass: %d %+v", code, resp)
	}
	rig.sm.mu.Lock()
	rig.sm.userAgentLastSeen[vfoTestUser] = time.Now().Add(-6 * time.Minute)
	rig.sm.mu.Unlock()
	rig.sm.cleanupOrphanedUserAgents()
	if _, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: vfoTestUser, HumanPass: pass}, nil); resp.Code != HumanCheckRequired {
		t.Errorf("back after five minutes on an old pass: %+v", resp)
	}
	if len(rig.sm.humanAdmitted) != 0 {
		t.Errorf("%d admissions left behind", len(rig.sm.humanAdmitted))
	}
}

func TestHumanCheckPassSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "key")
	cfg := HumanCheckConfig{Enabled: true, PassHours: 24}
	a, err := NewHumanCheck(cfg, path, humanTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	c := a.newChallenge(vfoTestIP)
	made, _ := a.openSecret(c.Secret)
	pass, _ := a.passFor(c.Secret, made)
	b, err := NewHumanCheck(cfg, path, humanTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	if b.passID(pass) == "" || a.cookieName() != b.cookieName() {
		t.Error("pass lost in a restart")
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("key file: %v %v", fi, err)
	}
	// Nowhere to save it: still works, until the restart.
	if hc, err := NewHumanCheck(cfg, filepath.Join(path, "no", "such"), humanTestInstance); err != nil || hc.newChallenge(vfoTestIP).Secret == "" {
		t.Errorf("without a key file: %v", err)
	}
}

func TestHumanCheckBypass(t *testing.T) {
	const lan = "192.168.1.5"
	header := func(k, v string) func(*http.Request) {
		return func(r *http.Request) { r.Header.Set(k, v) }
	}
	for _, tc := range []struct {
		name, ip, password string
		edit               func(*http.Request)
		want               int
	}{
		{"password", vfoTestIP, vfoTestPW, nil, http.StatusOK},
		{"local", lan, "", nil, http.StatusOK},
		{"wrong password", vfoTestIP, "wrong", nil, http.StatusForbidden},
		{"local address, hidden visitor", lan, "", header("X-Forwarded-For", "203.0.113.50"), http.StatusForbidden},
		{"local address, Cloudflare tunnel", lan, "", header("CF-Connecting-IP", "203.0.113.50"), http.StatusForbidden},
		{"hidden visitor with the password", lan, vfoTestPW, header("X-Real-IP", "203.0.113.50"), http.StatusOK},
	} {
		rig := newHumanRig(t)
		code, resp := rig.connect(tc.ip, ConnectionCheckRequest{UserSessionID: vfoTestUser, Password: tc.password}, tc.edit)
		if code != tc.want {
			t.Errorf("%s: %d %+v, want %d", tc.name, code, resp, tc.want)
		}
		if tc.want == http.StatusOK {
			if _, err := rig.sm.CreateSessionWithBandwidthAndPassword(7100000, "usb", 3000, tc.ip, tc.ip, vfoTestUser, tc.password); err != nil {
				t.Errorf("%s: session: %v", tc.name, err)
			}
		}
	}

	// A trusted proxy that names the visitor is believed; one that does not is not.
	rig := newHumanRig(t)
	old := globalConfig
	t.Cleanup(func() { globalConfig = old })
	globalConfig = rig.sm.config
	rig.sm.config.Server.TrustedProxyIPs = []string{"192.168.1.1"}
	if err := rig.sm.config.Server.parseTrustedProxyIPs(); err != nil {
		t.Fatal(err)
	}
	id := 0
	for ip, want := range map[string]int{lan: http.StatusOK, vfoTestIP: http.StatusForbidden, "": http.StatusForbidden} {
		id++
		if code, _ := rig.connect("192.168.1.1", ConnectionCheckRequest{UserSessionID: humanUUID(id)}, header("X-Real-IP", ip)); code != want {
			t.Errorf("trusted proxy forwarding %q: %d, want %d", ip, code, want)
		}
	}
}

func TestHumanCheckPassIsSharedByFourAtMost(t *testing.T) {
	rig := newHumanRig(t)
	rig.sm.config.Server.SessionCreateRateLimit = -1
	pass := rig.pass()
	join := func(n int) (string, error) {
		_, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(n), HumanPass: pass}, nil)
		if !resp.Allowed {
			return resp.Code, nil
		}
		_, err := rig.listen(humanUUID(n))
		return "", err
	}
	// Admitted now, listening only after four others: caught at the session.
	if _, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(99), HumanPass: pass}, nil); !resp.Allowed {
		t.Fatal(resp)
	}
	for n := range humanPassListeners {
		if code, err := join(n); code != "" || err != nil {
			t.Fatalf("listener %d: %q %v", n, code, err)
		}
	}
	if code, _ := join(50); code != HumanCheckRequired {
		t.Errorf("fifth listener: %q, want another check", code)
	}
	if _, err := rig.listen(humanUUID(99)); err != errHumanNotAdmitted {
		t.Errorf("fifth listener, admitted earlier: %v", err)
	}
	if _, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(0), HumanPass: pass}, nil); !resp.Allowed {
		t.Errorf("one of the four was refused on reconnecting: %+v", resp)
	}
	if _, err := rig.sm.CreateSpectrumSessionWithUserID(vfoTestIP, vfoTestIP, humanUUID(0)); err != nil {
		t.Errorf("spectrum for one of the four: %v", err)
	}
	if _, err := rig.sm.KickUserBySessionID(humanUUID(3)); err != nil {
		t.Fatal(err)
	}
	if code, err := join(51); code != "" || err != nil {
		t.Errorf("after one left: %q %v", code, err)
	}
}

// Our service being down must never be why somebody cannot listen.
func TestHumanCheckOutage(t *testing.T) {
	const up, suspend = `{"status":"ok","suspend":false}`, `{"status":"ok","suspend":true}`
	n := 0
	allowed := func(rig *humanRig) bool {
		n++
		_, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(n)}, nil)
		return resp.Allowed
	}

	// Down in each way, from the very first visitor on, with nobody watching.
	for name, health := range map[string]string{"error": "", "nonsense": "<html>", "turnstile down": `{"status":"turnstile unavailable"}`} {
		rig := newHumanRig(t)
		rig.health = health
		if !allowed(rig) {
			t.Errorf("%s: refused", name)
		}
	}
	rig := newHumanRig(t)
	setHumanURL(rig.hc, "http://127.0.0.1:1")
	if !allowed(rig) {
		t.Error("unreachable: refused")
	}
	rig = newHumanRig(t)
	hang := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer hang.Close()
	setHumanURL(rig.hc, hang.URL)
	rig.hc.client.Timeout = 100 * time.Millisecond
	if !allowed(rig) {
		t.Error("timing out: refused")
	}

	// Going down between two visitors, and coming back.
	rig = newHumanRig(t)
	if allowed(rig) {
		t.Fatal("open while the service is up")
	}
	rig.health = ""
	rig.clock = rig.clock.Add(humanProbeFresh)
	if st := rig.hc.Status(&rig.sm.config.Server); !st.Active || !st.Enabled {
		t.Errorf("status while up: %+v", st)
	}
	if !allowed(rig) {
		t.Error("refused after the service went down")
	}
	if st := rig.hc.Status(&rig.sm.config.Server); st.Active || st.FailingSince == nil || st.Counts.ByOutage != 1 {
		t.Errorf("status while down: %+v", st)
	}
	rec := httptest.NewRecorder()
	rig.hc.HandlePage(rec, httptest.NewRequest(http.MethodGet, "/human?next=/%3Fv1", nil), "", "")
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/?v1" {
		t.Errorf("the page while down: %d %q", rec.Code, rec.Header().Get("Location"))
	}
	if code, pass, _ := rig.verify(rig.hc.newChallenge(vfoTestIP).Secret, nil); code != http.StatusOK || pass != "" {
		t.Errorf("a waiting app while down: %d %q", code, pass)
	}
	rig.health = up
	rig.hc.probe(context.Background())
	if allowed(rig) {
		t.Error("still open once the service is back")
	}
	rig.health = suspend
	rig.clock = rig.clock.Add(humanProbeFresh)
	if !allowed(rig) {
		t.Error("refused while suspended")
	}
}

// The service refuses the visitors of receivers that the collector does not know,
// so those must not be sent there.
func TestHumanCheckUnregistered(t *testing.T) {
	rig := newHumanRig(t)
	known, registers, reports, stats := false, false, 0, http.StatusForbidden
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			if got := r.URL.Query().Get("i"); got != humanInstanceTag(humanTestUUID) {
				t.Errorf("asked about %q", got)
			}
			fmt.Fprintf(w, `{"status":"ok","known":%v}`, known)
		case "/instance/report":
			reports++
			if known = registers; !known {
				w.WriteHeader(http.StatusForbidden)
			}
			fmt.Fprint(w, `{}`)
		case "/instance/stats":
			w.WriteHeader(stats)
		}
	}))
	defer srv.Close()
	setHumanURL(rig.hc, srv.URL)
	n := 0
	expect := func(when string, allowed bool, wantReports int) {
		t.Helper()
		n++
		_, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(n)}, nil)
		st := rig.hc.Status(&rig.sm.config.Server)
		if resp.Allowed != allowed || st.Active == allowed || st.Unregistered != allowed || reports != wantReports {
			t.Errorf("%s: allowed %v after %d reports, %+v", when, resp.Allowed, reports, st)
		}
	}
	ctx := context.Background()
	expect("a visitor before anything else", true, 0)
	rig.hc.tick(ctx)
	expect("not in the collector", true, 1)
	rec := httptest.NewRecorder()
	rig.hc.HandleStats(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "unregistered") {
		t.Errorf("statistics: %d %s", rec.Code, rec.Body)
	}
	registers = true
	rig.clock = rig.clock.Add(humanProbeEvery)
	rig.hc.tick(ctx)
	expect("known from its next report on", false, 2)
	rig.clock = rig.clock.Add(humanProbeEvery)
	rig.hc.tick(ctx)
	expect("no report due", false, 2)
	known = false
	rig.clock = rig.clock.Add(humanProbeFresh)
	expect("deleted from the collector", true, 2)
	known, registers = true, false
	rig.hc.probe(ctx)
	rig.clock = rig.clock.Add(humanReportEvery)
	rig.hc.tick(ctx)
	expect("found out by its own report", true, 3)

	// Without a UUID there is nothing to be known by.
	rig = newHumanRig(t)
	rig.hc.instance = func() (string, string) { return "", "" }
	if _, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(99)}, nil); !resp.Allowed {
		t.Error("refused without an instance UUID")
	}
}

// Many visitors at once while it hangs share one question.
func TestHumanCheckAsksOnceForManyVisitors(t *testing.T) {
	rig := newHumanRig(t)
	var asked atomic.Int32
	hang := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		<-r.Context().Done()
	}))
	defer hang.Close()
	setHumanURL(rig.hc, hang.URL)
	rig.hc.client.Timeout = 200 * time.Millisecond
	var wg sync.WaitGroup
	for range 50 {
		wg.Go(func() {
			if !rig.hc.openToAll() {
				t.Error("refused")
			}
		})
	}
	wg.Wait()
	if n := asked.Load(); n != 1 {
		t.Errorf("asked %d times", n)
	}
}

func TestHumanCheckKeyRefresh(t *testing.T) {
	rig := newHumanRig(t)
	for _, bad := range []string{"", `{}`, `{"keys":{"a":"short"}}`,
		`{"test_mode":true,"keys":{"a":"AReg1Ssz6-20IEi_mi7OTyO81DbmWNCR_sOzeGvu5o4"}}`} {
		rig.health = bad
		if rig.hc.refreshKeys(context.Background()) == nil || rig.hc.keys["testkey"] == nil {
			t.Errorf("%q replaced the keys", bad)
		}
	}
	rig.health = `{"keys":{"new":"AReg1Ssz6-20IEi_mi7OTyO81DbmWNCR_sOzeGvu5o4"}}`
	// A key changed since we last asked is fetched when it is first seen.
	rig.clock = rig.clock.Add(humanProbeFresh)
	_ = rig.hc.verifyStatement(HumanStatement{Version: 1, KeyID: "new"})
	if rig.hc.keys["new"] == nil || rig.hc.keys["testkey"] != nil {
		t.Error("new keys not taken")
	}
}

// An app does the check in the system browser, and collects the pass itself.
func TestHumanCheckInAnotherBrowser(t *testing.T) {
	rig := newHumanRig(t)
	c, other := rig.hc.newChallenge(vfoTestIP), rig.hc.newChallenge(vfoTestIP)
	forged := rig.sign(c.Challenge)
	forged.Challenge = other.Challenge
	if rec := humanPost(rig.hc.HandleApprove, vfoTestIP, forged, nil); rec.Code != http.StatusForbidden {
		t.Errorf("forged approval: %d", rec.Code)
	}
	if rec := humanPost(rig.hc.HandleApprove, "198.51.100.9", rig.sign(c.Challenge), nil); rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "pass") {
		t.Fatalf("approve: %d %s", rec.Code, rec.Body)
	}
	if code, _, _ := rig.verify(other.Secret, nil); code != http.StatusAccepted {
		t.Errorf("somebody else's challenge: %d, want 202", code)
	}
	if code, pass, _ := rig.verify(c.Secret, nil); code != http.StatusOK || rig.hc.passID(pass) == "" {
		t.Errorf("collect: %d %q", code, pass)
	}
	rig.clock = rig.clock.Add(humanApprovalLife + time.Second)
	if code, _, _ := rig.verify(c.Secret, nil); code != http.StatusAccepted {
		t.Errorf("collect too late: %d, want 202", code)
	}
}

// Their sessions carry ids of the server's own making.
func TestHumanCheckLeavesKiwiAndWebSDRAlone(t *testing.T) {
	rig := newHumanRig(t)
	for _, id := range []string{"kiwi-123456789-" + vfoTestIP, websdrUserSessionID("", vfoTestIP)} {
		if _, err := rig.listen(id); err != nil {
			t.Errorf("%s: %v", id, err)
		}
	}
	if _, err := rig.sm.CreateSpectrumSession(); err != nil {
		t.Errorf("internal session: %v", err)
	}
}

func TestHumanCheckPage(t *testing.T) {
	rig := newHumanRig(t)
	page := func(query string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		rig.hc.HandlePage(rec, httptest.NewRequest(http.MethodGet, "/human"+query, nil), "M9PSY-1", `Bob's <SDR>`)
		return rec
	}
	rec := page("?next=/%3Fv1")
	if b := rec.Body.String(); rec.Code != http.StatusOK || !strings.Contains(b, "Bob&#39;s &lt;SDR&gt;") || !strings.Contains(b, `next = "/?v1"`) || strings.Contains(b, "ZgotmplZ") {
		t.Errorf("page: %d %s", rec.Code, b)
	}
	c := rig.hc.newChallenge(vfoTestIP).Challenge
	if rec := page("?c=" + c); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), c) ||
		!strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") || strings.Contains(rec.Body.String(), "I have a password") {
		t.Errorf("app page: %d %v", rec.Code, rec.Header())
	}
	if rec := page("?c=nonsense"); rec.Code != http.StatusBadRequest {
		t.Errorf("bad challenge: %d", rec.Code)
	}
	for in, want := range map[[2]string]string{
		{"M9PSY-1", "Loop & amp"}: `<h1>M9PSY-1</h1>
<p id="name">Loop &amp; amp</p>`,
		{"", "Loop"}:           "<h1>Loop</h1>\n<p id=\"intro\">",
		{"M9PSY-1", ""}:        "<h1>M9PSY-1</h1>\n<p id=\"intro\">",
		{"M9PSY-1", "m9psy-1"}: "<h1>M9PSY-1</h1>\n<p id=\"intro\">",
		{"", ""}:               "<h1>UberSDR</h1>\n<p id=\"intro\">",
	} {
		rec := httptest.NewRecorder()
		rig.hc.HandlePage(rec, httptest.NewRequest(http.MethodGet, "/human", nil), in[0], in[1])
		if !strings.Contains(rec.Body.String(), want) {
			t.Errorf("heading for %q is not %q", in, want)
		}
	}
	for in, want := range map[string]string{
		"/": "/", "/?v1&freq=7100": "/?v1&freq=7100", "/noisefloor.html#x": "/noisefloor.html#x",
		"": "/", "https://evil.example/": "/", "//evil.example": "/", `/\evil.example`: "/", "/\t/evil.example": "/",
		"javascript:alert(1)": "/", "/human?next=/": "/", "noslash": "/",
	} {
		if got := humanNext(in); got != want {
			t.Errorf("humanNext(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestHumanCheckConfig(t *testing.T) {
	const ours = "https://verify.ubersdr.org"
	for in, want := range map[string]HumanCheckConfig{
		"":                {false, ours, 24, false, ""},
		"human_check: {}": {false, ours, 24, false, ""},
		"human_check:\n  enabled: true\n  pass_hours: 72":                 {true, ours, 72, false, ""},
		"human_check:\n  enabled: true\n  pass_hours: 9999":               {true, ours, 24, false, ""},
		"human_check:\n  verify_url: ' https://check.example.org/v/ '":    {false, "https://check.example.org/v", 24, false, ""},
		"human_check:\n  verify_url: http://check.example.org":            {false, ours, 24, false, ""},
		"human_check:\n  verify_url: http://localhost:5600":               {false, "http://localhost:5600", 24, false, ""},
		"human_check:\n  verify_url: check.example.org":                   {false, ours, 24, false, ""},
		"human_check:\n  verify_url: \"https://a.example; script-src *\"": {false, ours, 24, false, ""},
	} {
		var s ServerConfig
		if err := yaml.Unmarshal([]byte(in), &s); err != nil {
			t.Fatal(err)
		}
		s.HumanCheck.normalise()
		if s.HumanCheck != want {
			t.Errorf("%q = %+v, want %+v", in, s.HumanCheck, want)
		}
	}
	// What a new installation gets.
	data, err := os.ReadFile(filepath.Join("config", "config.yaml.example"))
	if err != nil {
		t.Fatal(err)
	}
	var example struct {
		Server struct {
			HumanCheck HumanCheckConfig `yaml:"human_check"`
		} `yaml:"server"`
	}
	if err := yaml.Unmarshal(data, &example); err != nil || example.Server.HumanCheck != (HumanCheckConfig{false, ours, 24, false, ""}) {
		t.Errorf("config.yaml.example: %+v %v", example, err)
	}
	b, _ := json.Marshal(InstanceReport{HumanCheck: true})
	if !strings.Contains(string(b), `"human_check":true`) {
		t.Error("not in the report to the collector")
	}
}

func TestHumanCheckStats(t *testing.T) {
	// The same value is tested in ubersdr-aux/verify.
	if got := humanInstanceTag(strings.ToUpper(humanTestUUID)); got != "e9wHmVN16wC5whdA722SnQ" {
		t.Errorf("tag = %q", got)
	}

	rig := newHumanRig(t)
	type report struct {
		Batch, Callsign, Version string
		Parts                    []struct {
			Age      int64
			Counts   humanCounts
			Visitors []humanVisitor
		}
	}
	var got report
	answer := http.StatusOK
	var secrets []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secrets = append(secrets, r.Header.Get("X-Instance-Secret"))
		if strings.Contains(r.URL.String(), humanTestUUID) {
			t.Error("private UUID in an address, where it would be logged")
		}
		switch r.URL.Path {
		case "/health":
			fmt.Fprint(w, `{"status":"ok"}`)
		case "/instance/report":
			got = report{}
			if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
				t.Error(err)
			}
			w.WriteHeader(answer)
			fmt.Fprint(w, `{"ok":true}`)
		case "/instance/stats":
			fmt.Fprintf(w, `{"days":[],"asked_for":%q}`, r.URL.Query().Get("days"))
		}
	}))
	defer srv.Close()
	setHumanURL(rig.hc, srv.URL)

	// Nothing a browser is given may hold the private UUID.
	rec := humanPost(func(w http.ResponseWriter, r *http.Request) {
		handleConnectionCheck(w, r, rig.sm, rig.bans, NewConnectionRateLimiter(1000))
	}, vfoTestIP, ConnectionCheckRequest{UserSessionID: vfoTestUser}, nil)
	page := httptest.NewRecorder()
	rig.hc.HandlePage(page, httptest.NewRequest(http.MethodGet, "/human", nil), "", "")
	for name, body := range map[string]string{"/connection": rec.Body.String(), "/human": page.Body.String()} {
		if strings.Contains(strings.ToLower(body), humanTestUUID) || !strings.Contains(body, humanInstanceTag(humanTestUUID)) {
			t.Errorf("%s: %s", name, body)
		}
	}

	if !strings.Contains(rec.Body.String(), "\\u0026v="+rig.hc.visitorLabel(vfoTestIP)+`"`) {
		t.Errorf("no visitor label in %s", rec.Body)
	}

	// Every address in an IPv6 /64 is one visitor.
	for _, ip := range []string{"2001:db8::1", "2001:db8::2"} {
		rig.connect("["+ip+"]", ConnectionCheckRequest{UserSessionID: vfoTestUser}, nil)
	}
	// The service fails, and an hour goes by before it works again.
	send := func(want int) report {
		t.Helper()
		if answer = want; (rig.hc.report(context.Background()) == nil) != (want == http.StatusOK) {
			t.Fatalf("report with a reply of %d", want)
		}
		return got
	}
	first := send(http.StatusServiceUnavailable)
	rig.clock = rig.clock.Add(time.Hour)
	rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: vfoTestUser, Password: vfoTestPW}, nil)
	again, next := send(http.StatusOK), send(http.StatusOK)
	if first.Batch == "" || again.Batch != first.Batch || next.Batch == first.Batch || first.Callsign != "M9PSY" || first.Version != Version || secrets[len(secrets)-1] != humanTestUUID {
		t.Errorf("reports %+v, %+v, %+v with %q", first, again, next, secrets)
	}
	if p := again.Parts; len(p) != 1 || p[0].Age != 3600 || p[0].Counts.Asked != 3 || len(p[0].Visitors) != 2 {
		t.Fatalf("first hour: %+v", p)
	}
	visitors := map[string]humanVisitor{}
	for _, v := range again.Parts[0].Visitors {
		visitors[v.IP] = v
	}
	if v := visitors["2001:db8::/64"]; v.Asked != 2 || v.Client != "test" || visitors[vfoTestIP].Label != rig.hc.visitorLabel(vfoTestIP) {
		t.Errorf("visitors: %+v", visitors)
	}
	if p := next.Parts; len(p) != 1 || p[0].Age != 0 || p[0].Counts != (humanCounts{ByPassword: 1}) || len(p[0].Visitors) != 0 {
		t.Errorf("next hour: %+v", p)
	}
	if empty := send(http.StatusOK); len(empty.Parts) != 0 {
		t.Errorf("sent again: %+v", empty)
	}
	// One that it will never take is not sent for ever.
	if bad, after := send(http.StatusBadRequest), send(http.StatusOK); bad.Batch == after.Batch {
		t.Error("a report that was not understood was sent again")
	}
	// Unsent counts do not grow without end.
	for i := range 3 * humanMaxVisitors {
		if i%100 == 0 {
			rig.clock = rig.clock.Add(time.Hour)
		}
		rig.hc.countAsked(fmt.Sprintf("10.1.%d.%d", i/250, i%250), "x")
	}
	p := send(http.StatusOK).Parts
	all := 0
	for _, part := range p {
		all += len(part.Visitors)
	}
	if len(p) > humanMaxParts || all > humanMaxVisitors {
		t.Errorf("%d parts, %d visitors", len(p), all)
	}
	stats := httptest.NewRecorder()
	rig.hc.HandleStats(stats, httptest.NewRequest(http.MethodGet, "/admin/human-check/stats?days=7", nil))
	if stats.Code != http.StatusOK || !strings.Contains(stats.Body.String(), `"asked_for":"7"`) {
		t.Errorf("stats: %d %s", stats.Code, stats.Body)
	}

	// A redirect must not take the private UUID elsewhere.
	elsewhere := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		t.Errorf("followed a redirect with %q", r.Header.Get("X-Instance-Secret"))
	}))
	defer elsewhere.Close()
	moved := httptest.NewServer(http.RedirectHandler(elsewhere.URL, http.StatusTemporaryRedirect))
	defer moved.Close()
	setHumanURL(rig.hc, moved.URL)
	if rig.hc.report(context.Background()) == nil {
		t.Error("a redirect counted as a report")
	}
	stats = httptest.NewRecorder()
	rig.hc.HandleStats(stats, httptest.NewRequest(http.MethodGet, "/admin/human-check/stats", nil))
	if stats.Code != http.StatusBadGateway {
		t.Errorf("stats after a redirect: %d", stats.Code)
	}
	stats = httptest.NewRecorder()
	(*HumanCheck)(nil).HandleStats(stats, httptest.NewRequest(http.MethodGet, "/admin/human-check/stats", nil))
	if stats.Code != http.StatusNotFound {
		t.Errorf("stats with the check off: %d", stats.Code)
	}
}

// The admin page switches the check while people are listening.
func TestHumanCheckSwitchedLive(t *testing.T) {
	defer mcpAuth.Store(nil) // which saving a config sets, for every test after this one
	rig := newHumanRig(t)
	service := rig.hc.verifyURL()
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte("admin:\n  name: test\nserver:\n  max_sessions: 5\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(t.TempDir(), "key")
	hc, err := NewHumanCheck(HumanCheckConfig{}, keyPath, humanTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	rig.hc = hc
	rig.sm.SetHumanCheck(hc)
	rig.sm.config.Server.HumanCheck = HumanCheckConfig{}
	rig.sm.config.InitLiveState()
	ah := &AdminHandler{config: rig.sm.config, configFile: path, sessions: rig.sm}
	patch := func(body string) {
		t.Helper()
		code, out := doJSON(t, ah.HandleConfig, http.MethodPatch, "/admin/config", body)
		if code != http.StatusOK || !strings.Contains(fmt.Sprint(out["message"]), "no restart needed") {
			t.Fatalf("PATCH %s: %d %v", body, code, out)
		}
	}
	connect := func(n int) ConnectionCheckResponse {
		_, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(n)}, nil)
		return resp
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { hc.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	if resp := connect(1); !resp.Allowed {
		t.Fatalf("off: %+v", resp)
	}
	listener, err := rig.listen(humanUUID(1))
	if err != nil {
		t.Fatal(err)
	}
	patch(fmt.Sprintf(`{"server.human_check.enabled":true,"server.human_check.verify_url":%q}`, service))
	if !rig.sm.config.HumanCheckEnabled() || !hc.On() {
		t.Error("not on")
	}
	asked := connect(2)
	if asked.Code != HumanCheckRequired || asked.HumanChallenge.Origin != service {
		t.Errorf("a newcomer after it was turned on: %+v", asked)
	}
	if _, ok := rig.sm.GetSession(listener.ID); !ok {
		t.Error("cut off somebody who was listening")
	}
	if resp := connect(1); resp.Code != HumanCheckRequired {
		t.Errorf("a listener who connects again: %+v", resp)
	}

	// Another service: the built-in keys are not its keys, and it is asked for them.
	hc.mu.Lock()
	_, ours := hc.keys["51e2f789a906b289"]
	hc.mu.Unlock()
	if ours {
		t.Error("trusts the keys of verify.ubersdr.org for another service")
	}
	hc.Configure(HumanCheckConfig{Enabled: true})
	hc.mu.Lock()
	_, ours = hc.keys["51e2f789a906b289"]
	hc.mu.Unlock()
	if !ours || hc.verifyURL() != humanVerifyURL {
		t.Error("the built-in keys did not come back with the default address")
	}

	patch(`{"server.human_check.enabled":false}`)
	if rig.sm.config.HumanCheckEnabled() {
		t.Error("still on")
	}
	if resp := connect(3); !resp.Allowed {
		t.Errorf("a newcomer after it was turned off: %+v", resp)
	}
	if _, err := rig.listen(humanUUID(3)); err != nil {
		t.Error(err)
	}
	// Somebody who was in the middle of it.
	if rec := humanPost(hc.HandleVerify, vfoTestIP, map[string]any{"secret": asked.HumanChallenge.Secret}, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "not_needed") {
		t.Errorf("an app that was waiting: %d %s", rec.Code, rec.Body)
	}
	for target, want := range map[string]int{"/human?next=/x": http.StatusFound, "/human?c=" + asked.HumanChallenge.Challenge: http.StatusOK} {
		rec := httptest.NewRecorder()
		hc.HandlePage(rec, httptest.NewRequest(http.MethodGet, target, nil), "", "")
		if rec.Code != want || strings.Contains(rec.Body.String(), "/embed") {
			t.Errorf("%s: %d %s", target, rec.Code, rec.Body)
		}
	}
	// What is in the file is what runs, and the other settings are untouched.
	data, _ := os.ReadFile(path)
	if s := string(data); !strings.Contains(s, "enabled: false") || !strings.Contains(s, "max_sessions: 5") || !strings.Contains(s, service) {
		t.Errorf("config.yaml:\n%s", s)
	}
}

func TestHumanCheckSwitchedWhileInUse(t *testing.T) {
	rig := newHumanRig(t)
	other := rig.hc.verifyURL()
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			for n := range 30 {
				if i == 0 {
					rig.hc.Configure(HumanCheckConfig{Enabled: n%2 == 0, VerifyURL: other, PassHours: 1 + n})
					continue
				}
				if _, resp := rig.connect(vfoTestIP, ConnectionCheckRequest{UserSessionID: humanUUID(100*i + n)}, nil); !resp.Allowed && resp.Code != HumanCheckRequired {
					t.Errorf("%+v", resp)
				}
				rig.hc.Status(&rig.sm.config.Server)
			}
		})
	}
	wg.Wait()
}
