package main

import (
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// One WebSDR page is one listener: see websdrUserSessionID.

type websdrPageRig struct {
	t  *testing.T
	sm *SessionManager
	h  *WebSDRHandler
	ws string
}

func newWebSDRPageRig(t *testing.T, maxPerIP int) *websdrPageRig {
	t.Helper()
	cfg := &Config{}
	cfg.Audio.DefaultSampleRate = 12000
	cfg.Server.MaxSessions = 20
	cfg.Server.MaxSessionsIP = maxPerIP
	cfg.Server.SessionTimeout = 600
	sm := NewSessionManager(cfg, &stubRadiod{}, nil)
	h := NewWebSDRHandler(sm, &AudioReceiver{}, cfg, NewIPBanManager(t.TempDir()+"/bans.yaml"), nil)
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return &websdrPageRig{t: t, sm: sm, h: h, ws: "ws" + strings.TrimPrefix(srv.URL, "http")}
}

func (r *websdrPageRig) open(path string) *websocket.Conn {
	r.t.Helper()
	c, _, err := websocket.DefaultDialer.Dial(r.ws+path, nil)
	if err != nil {
		r.t.Fatalf("%s: %v", path, err)
	}
	r.t.Cleanup(func() { c.Close() })
	return c
}

func (r *websdrPageRig) audio(pid string) *websocket.Conn { return r.open("/~~stream?v=11&pid=" + pid) }
func (r *websdrPageRig) waterfall(pid string) *websocket.Conn {
	return r.open("/~~waterstream0?format=9&width=1024&zoom=0&start=0&pid=" + pid)
}

// expect waits for the receiver to hold this many users and connections.
func (r *websdrPageRig) expect(what string, users, sessions int) {
	r.t.Helper()
	var u, s int
	for i := 0; i < 100; i++ {
		if u, s = r.sm.GetNonBypassedUserCount(), r.sm.GetSessionCount(); u == users && s == sessions {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	r.t.Fatalf("%s: %d users on %d connections, want %d on %d", what, u, s, users, sessions)
}

func TestWebSDRPageIsOneListener(t *testing.T) {
	r := newWebSDRPageRig(t, 2)
	wf := r.waterfall("aaaaaaaaaaaaaaaa")
	time.Sleep(1100 * time.Millisecond) // never the same second
	r.audio("aaaaaaaaaaaaaaaa")
	r.expect("audio a second after the waterfall", 1, 2)

	wf.Close()
	r.expect("waterfall hidden", 1, 1)
	time.Sleep(1100 * time.Millisecond)
	r.waterfall("aaaaaaaaaaaaaaaa")
	r.expect("waterfall shown again", 1, 2)

	// Another tab is another listener, and two fit within max_sessions_ip 2.
	r.waterfall("bbbbbbbbbbbbbbbb")
	r.audio("bbbbbbbbbbbbbbbb")
	r.expect("a second tab", 2, 4)
}

func TestWebSDRUserSessionID(t *testing.T) {
	const ip = "203.0.113.7"
	if got := websdrUserSessionID("k3j5h2g8f1d9s7a6", ip); got != "websdr-k3j5h2g8f1d9s7a6-"+ip {
		t.Errorf("page id not used: %q", got)
	}
	for _, bad := range []string{"", "short", "UPPERCASE1", "has-dash-in", "undefined!", "a b c d e f", strings.Repeat("a", 33), "abcdefgh\n"} {
		before := time.Now().Unix()
		got := websdrUserSessionID(bad, ip)
		ok := false
		for s := before; s <= time.Now().Unix(); s++ {
			ok = ok || got == "websdr-"+itoa(int(s))+"-"+ip
		}
		if !ok {
			t.Errorf("pid %q gave %q, want an id from the clock", bad, got)
		}
		if protocolFromUserSessionID(got) != "websdr" {
			t.Errorf("%q is not recognised as a WebSDR id", got)
		}
	}
}

// The page's audio can reconnect before the server has let go of the old one.
func TestWebSDRReconnectKeepsUserListed(t *testing.T) {
	h := &WebSDRHandler{users: make(map[string]*websdrUserEntry)}
	old, fresh := &websdrUserEntry{sessionID: "websdr-p-1"}, &websdrUserEntry{sessionID: "websdr-p-1"}
	h.registerUser(old)
	h.registerUser(fresh)
	h.unregisterUser(old)
	if n := len(h.getUsers()); n != 1 {
		t.Fatalf("%d users listed after the old connection closed, want the new one", n)
	}
	h.unregisterUser(fresh)
	if n := len(h.getUsers()); n != 0 {
		t.Fatalf("%d users listed after both closed", n)
	}
}

// bandinfo.js has to put the same id on every socket, and leave a constructor the
// client's own feature test (WebSocket.CLOSING) still accepts.
func TestWebSDRBandInfoNamesThePage(t *testing.T) {
	r := newWebSDRPageRig(t, 0)
	rec := httptest.NewRecorder()
	r.h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/tmp/bandinfo.js", nil))
	if !strings.HasPrefix(rec.Body.String(), websdrPageIDJS) {
		t.Fatal("bandinfo.js does not start by naming the page")
	}
	if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "no-cache") && !strings.Contains(cc, "no-store") {
		t.Errorf("bandinfo.js may be cached (%q)", cc)
	}

	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	cmd := exec.Command(node, "-e", `
const src = require('fs').readFileSync(0, 'utf8'), assert = require('assert');
function page() {
  const urls = [];
  function W(u, p) { this.url = u; this.args = arguments.length; urls.push(u); }
  Object.assign(W, {CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3});
  const window = {WebSocket: W};
  new Function('window', src + ';return bandinfo')(window);
  return {S: window.WebSocket, W, urls};
}
const a = page(), b = page();
const s = new a.S('ws://h/~~stream'), w = new a.S('ws://h/~~waterstream0?format=9&start=0'), o = new a.S('ws://h/other', 'proto');
const id = /^ws:\/\/h\/~~stream\?pid=([0-9a-z]{16})$/.exec(s.url)[1];
assert.strictEqual(w.url, 'ws://h/~~waterstream0?format=9&start=0&pid=' + id);
assert.strictEqual(o.url, 'ws://h/other');
assert.deepStrictEqual([s.args, o.args], [1, 2]);
assert(s instanceof a.S && s instanceof a.W);
assert.deepStrictEqual([a.S.CONNECTING, a.S.OPEN, a.S.CLOSING, a.S.CLOSED], [0, 1, 2, 3]);
assert.notStrictEqual(new b.S('ws://h/~~stream').url, s.url);
new Function('window', src)({}); // no WebSocket at all
`)
	cmd.Stdin = strings.NewReader(rec.Body.String())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}
