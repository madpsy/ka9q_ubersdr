package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

// feedServer is a skimmer feed that sends one spot to each connection and
// holds it open, counting connections and seeing them close.
type feedServer struct {
	*httptest.Server
	conns  atomic.Int32
	closed atomic.Int32
}

func newFeedServer(t *testing.T) *feedServer {
	t.Helper()
	fs := &feedServer{}
	fs.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fs.conns.Add(1)
		defer fs.closed.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fmt.Fprint(w, sseSpot(feedCWQRZ))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	t.Cleanup(fs.Close)
	return fs
}

func (fs *feedServer) feedURL() string { return fs.URL + "/api/feed" }

// hostPort splits the server's address for a proxy entry.
func (fs *feedServer) hostPort(t *testing.T) (string, int) {
	t.Helper()
	u, _ := url.Parse(fs.URL)
	host, p, _ := net.SplitHostPort(u.Host)
	port, _ := strconv.Atoi(p)
	return host, port
}

func TestSkimmerFeedReconfigure(t *testing.T) {
	a, b := newFeedServer(t), newFeedServer(t)
	c := NewSkimmerFeedClient(SkimmerFeedConfig{URL: a.feedURL()}, 0)
	defer c.Stop()

	if c.Reconfigure(false, a.feedURL()) {
		t.Fatal("off to off reported a change")
	}
	if !c.Reconfigure(true, a.feedURL()) || !c.Running() {
		t.Fatal("not started")
	}
	waitForFeed(t, "connected to a", func() bool { return c.Status().Connected })
	waitForFeed(t, "the spot taken", func() bool { return c.Status().LastEventID != "" })
	if c.Reconfigure(true, a.feedURL()) {
		t.Fatal("on to on, same URL, reported a change")
	}

	// Off: the HTTP stream is closed and the client stops.
	if !c.Reconfigure(false, a.feedURL()) || c.Running() {
		t.Fatal("not stopped")
	}
	waitForFeed(t, "a's stream closed", func() bool { return a.closed.Load() == 1 })
	if c.Status().Connected {
		t.Fatal("still connected after stop")
	}

	// On again at another URL: a different feed, so no resume point.
	if !c.Reconfigure(true, b.feedURL()) {
		t.Fatal("new URL not taken")
	}
	waitForFeed(t, "connected to b", func() bool { return b.conns.Load() == 1 && c.Status().Connected })
	if c.URL() != b.feedURL() || a.conns.Load() != 1 {
		t.Fatalf("url %q, a connections %d", c.URL(), a.conns.Load())
	}

	// A URL change while running reconnects.
	if !c.Reconfigure(true, a.feedURL()) {
		t.Fatal("URL change while running not taken")
	}
	waitForFeed(t, "back on a", func() bool { return a.conns.Load() == 2 && b.closed.Load() == 1 })

	// Empty is the default.
	c.Reconfigure(false, "")
	if c.URL() != skimmerFeedDefaultURL {
		t.Fatalf("url = %q", c.URL())
	}
}

// fakeTelnetSkimmer accepts CW Skimmer telnet logins and reports each
// connection's end on closed.
func fakeTelnetSkimmer(t *testing.T) (port int, accepted *atomic.Int32, closed chan struct{}) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	accepted = &atomic.Int32{}
	closed = make(chan struct{}, 8)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			accepted.Add(1)
			go func() {
				defer conn.Close()
				fmt.Fprint(conn, "Please enter your callsign: ")
				r := bufio.NewReader(conn)
				if _, err := r.ReadString('\n'); err != nil {
					closed <- struct{}{}
					return
				}
				fmt.Fprint(conn, "Hello N0CALL\r\n")
				for {
					if _, err := r.ReadString('\n'); err != nil {
						closed <- struct{}{}
						return
					}
				}
			}()
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, accepted, closed
}

// The CW telnet connection is held off while the feed is on and comes back
// when it goes off, without a restart; turning the feed on closes it.
func TestCWClientFeedOnlyLiveHandover(t *testing.T) {
	port, accepted, closed := fakeTelnetSkimmer(t)
	cfg := &CWSkimmerConfig{Enabled: true, Host: "127.0.0.1", Port: port, Callsign: "N0CALL"}
	c := NewCWSkimmerClient(cfg, nil, 0, 0, 30_000_000)
	c.SetFeedOnly(true)
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	defer c.Stop()

	time.Sleep(300 * time.Millisecond)
	if accepted.Load() != 0 {
		t.Fatal("connected while the feed is on")
	}

	c.SetFeedOnly(false)
	if !c.TelnetEnabled() {
		t.Fatal("telnet not enabled with the feed off")
	}
	waitWithin(t, 5*time.Second, "telnet connected", func() bool { return c.IsConnected() })

	c.SetFeedOnly(true)
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("the telnet connection was not closed when the feed came on")
	}
	if c.IsConnected() {
		t.Fatal("still marked connected")
	}
	n := accepted.Load()
	time.Sleep(1500 * time.Millisecond)
	if accepted.Load() != n {
		t.Fatal("reconnected while the feed is on")
	}
}

func waitWithin(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestApplySkimmerFeed(t *testing.T) {
	fs := newFeedServer(t)
	cfg := &Config{}
	cfg.InitLiveState()
	cw := &CWSkimmerConfig{}
	cwc := NewCWSkimmerClient(cw, nil, 0, 0, 30_000_000)
	md := &MultiDecoder{ingestOnly: true}
	feed := newSkimmerFeed(cfg, cw, md, cwc)
	defer feed.Stop()

	if cfg.DigitalSpotsEnabled() || cfg.CWSpotsEnabled(cw) || feed.Running() {
		t.Fatal("on before switched on")
	}
	on, off := true, false
	u := fs.feedURL()
	changed, warnings := applySkimmerFeed(cfg, cw, feed, md, cwc, skimmerFeedSettings{Enabled: &on, URL: &u})
	if !changed || len(warnings) != 0 {
		t.Fatalf("changed %v, warnings %v", changed, warnings)
	}
	if !cfg.DigitalSpotsEnabled() || !cfg.CWSpotsEnabled(cw) || !feed.Running() || !cwc.FeedOnly() {
		t.Fatal("flags, feed or CW handover not switched on")
	}
	waitForFeed(t, "connected", func() bool { return feed.Status().Connected })

	// The same settings again: nothing to do.
	if changed, _ := applySkimmerFeed(cfg, cw, feed, md, cwc, skimmerFeedSettings{Enabled: &on, URL: &u}); changed {
		t.Fatal("no-op reported a change")
	}
	// A section without the keys changes nothing.
	if changed, _ := applySkimmerFeed(cfg, cw, feed, md, cwc, skimmerFeedSettings{}); changed || !feed.Running() {
		t.Fatal("empty settings changed something")
	}

	// The decoders on too: warned of.
	cfg.Decoder.Enabled = true
	applySkimmerFeed(cfg, cw, feed, md, cwc, skimmerFeedSettings{Enabled: &off})
	_, warnings = applySkimmerFeed(cfg, cw, feed, md, cwc, skimmerFeedSettings{Enabled: &on})
	if len(warnings) != 1 || !strings.Contains(warnings[0], "decoder.enabled: false") {
		t.Fatalf("warnings = %v", warnings)
	}
	cfg.Decoder.Enabled = false

	changed, _ = applySkimmerFeed(cfg, cw, feed, md, cwc, skimmerFeedSettings{Enabled: &off})
	if !changed || cfg.DigitalSpotsEnabled() || feed.Running() || cwc.FeedOnly() {
		t.Fatal("not switched off")
	}
	waitForFeed(t, "stream closed", func() bool { return fs.closed.Load() == fs.conns.Load() })
}

func TestSkimmerFeedSettingsFrom(t *testing.T) {
	s := skimmerFeedSettingsFrom(map[string]interface{}{"skimmer_feed": map[string]interface{}{"enabled": true, "url": "http://x/api/feed"}})
	if s.Enabled == nil || !*s.Enabled || s.URL == nil || *s.URL != "http://x/api/feed" {
		t.Fatalf("settings = %+v", s)
	}
	if s := skimmerFeedSettingsFrom(map[string]interface{}{}); s.Enabled != nil || s.URL != nil {
		t.Fatalf("no section: %+v", s)
	}
}

// liveFeedAdmin is an admin handler on a config.yaml in a temp dir, with a
// feed client and a CW client as main.go wires them.
func liveFeedAdmin(t *testing.T, configYAML string) (*AdminHandler, string) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, []byte(configYAML), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	cfg.InitLiveState()
	cw := &CWSkimmerConfig{}
	cwc := NewCWSkimmerClient(cw, nil, 0, 0, 30_000_000)
	md := &MultiDecoder{ingestOnly: true}
	feed := newSkimmerFeed(cfg, cw, md, cwc)
	t.Cleanup(feed.Stop)
	ah := &AdminHandler{
		config:           cfg,
		configFile:       path,
		cwSkimmerConfig:  cw,
		cwSkimmerClient:  cwc,
		multiDecoder:     md,
		skimmerFeed:      feed,
		addonsConfig:     &AddonProxiesConfig{},
		addonsConfigPath: filepath.Join(dir, "addons.yaml"),
	}
	return ah, path
}

// readSkimmerFeedSection is config.yaml's skimmer_feed as written.
func readSkimmerFeedSection(t *testing.T, path string) map[string]interface{} {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]interface{}
	if err := yaml.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	sec, _ := m["skimmer_feed"].(map[string]interface{})
	return sec
}

func doJSON(t *testing.T, h http.HandlerFunc, method, target, body string) (int, map[string]interface{}) {
	t.Helper()
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	rec := httptest.NewRecorder()
	h(rec, req)
	var out map[string]interface{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out == nil {
		out = map[string]interface{}{"_body": rec.Body.String()}
	}
	return rec.Code, out
}

func TestPatchConfigSwitchesSkimmerFeedLive(t *testing.T) {
	fs := newFeedServer(t)
	ah, path := liveFeedAdmin(t, "admin:\n  name: test\nskimmer_feed:\n  enabled: false\n")

	body := fmt.Sprintf(`{"skimmer_feed.enabled": true, "skimmer_feed.url": %q}`, fs.feedURL())
	code, out := doJSON(t, ah.HandleConfig, "PATCH", "/admin/config", body)
	if code != 200 || !strings.Contains(fmt.Sprint(out["message"]), "no restart needed") {
		t.Fatalf("patch = %d %v", code, out)
	}
	if !ah.config.SkimmerFeedEnabled() || !ah.skimmerFeed.Running() || ah.skimmerFeed.URL() != fs.feedURL() {
		t.Fatal("feed not switched on live")
	}
	if sec := readSkimmerFeedSection(t, path); sec["enabled"] != true || sec["url"] != fs.feedURL() {
		t.Fatalf("config.yaml skimmer_feed = %v", sec)
	}
	waitForFeed(t, "connected", func() bool { return ah.skimmerFeed.Status().Connected })

	// A patch touching anything else still asks for a restart.
	code, out = doJSON(t, ah.HandleConfig, "PATCH", "/admin/config", `{"skimmer_feed.enabled": false, "admin.name": "x"}`)
	if code != 200 || !strings.Contains(fmt.Sprint(out["message"]), "Restart server") {
		t.Fatalf("mixed patch = %d %v", code, out)
	}
	if ah.config.SkimmerFeedEnabled() || ah.skimmerFeed.Running() {
		t.Fatal("feed not switched off live")
	}
}

func TestAllLiveConfigKeys(t *testing.T) {
	for _, c := range []struct {
		keys []string
		want bool
	}{
		{[]string{"skimmer_feed.enabled"}, true},
		{[]string{"skimmer_feed.enabled", "skimmer_feed.url"}, true},
		{[]string{"skimmer_feed"}, true},
		{[]string{"skimmer_feed.enabled", "admin.name"}, false},
		{[]string{"skimmer_feedx.enabled"}, false},
		{nil, false},
	} {
		u := map[string]interface{}{}
		for _, k := range c.keys {
			u[k] = true
		}
		if got := allLiveConfigKeys(u); got != c.want {
			t.Errorf("%v: %v", c.keys, got)
		}
	}
}

func skimmerProxyJSON(host string, port int) string {
	return fmt.Sprintf(`{"name":"skimmer","enabled":true,"host":%q,"port":%d,"strip_prefix":true,"require_admin":true,"rate_limit":100,"allowed_ips":["0.0.0.0/0"]}`, host, port)
}

// manage_addons.sh's install: adding the skimmer proxy turns the feed on at
// its host and port; updating it leaves the feed alone; deleting it turns
// the feed off.
func TestSkimmerAddonDrivesFeed(t *testing.T) {
	fs := newFeedServer(t)
	host, port := fs.hostPort(t)
	ah, path := liveFeedAdmin(t, "admin:\n  name: test\nskimmer_feed:\n  enabled: false\n")

	code, out := doJSON(t, ah.HandleAddonProxies, "POST", "/admin/addon-proxies", skimmerProxyJSON(host, port))
	if code != 201 || out["skimmer_feed"] != true || !strings.Contains(fmt.Sprint(out["message"]), "Skimmer feed turned on") {
		t.Fatalf("add = %d %v", code, out)
	}
	want := skimmerFeedURLFor(host, port)
	if sec := readSkimmerFeedSection(t, path); sec["enabled"] != true || sec["url"] != want {
		t.Fatalf("config.yaml skimmer_feed = %v, want on at %s", sec, want)
	}
	waitForFeed(t, "feed connected", func() bool { return ah.skimmerFeed.Status().Connected })

	// The operator turns the feed off; an update of the addon keeps it off.
	doJSON(t, ah.HandleConfig, "PATCH", "/admin/config", `{"skimmer_feed.enabled": false}`)
	code, out = doJSON(t, ah.HandleAddonProxies, "PUT", "/admin/addon-proxies?name=skimmer", skimmerProxyJSON(host, port))
	if code != 200 {
		t.Fatalf("update = %d %v", code, out)
	}
	if ah.config.SkimmerFeedEnabled() || readSkimmerFeedSection(t, path)["enabled"] != false {
		t.Fatal("an update switched the feed back on")
	}

	// Removal turns it off (here: already off) and keeps the URL.
	doJSON(t, ah.HandleConfig, "PATCH", "/admin/config", `{"skimmer_feed.enabled": true}`)
	code, out = doJSON(t, ah.HandleAddonProxies, "DELETE", "/admin/addon-proxies?name=skimmer", "")
	if code != 200 || out["skimmer_feed"] != false || !strings.Contains(fmt.Sprint(out["message"]), "Skimmer feed turned off") {
		t.Fatalf("delete = %d %v", code, out)
	}
	if sec := readSkimmerFeedSection(t, path); sec["enabled"] != false || sec["url"] != want {
		t.Fatalf("config.yaml skimmer_feed after delete = %v", sec)
	}
	if ah.skimmerFeed.Running() {
		t.Fatal("feed still running after the addon was deleted")
	}
}

func TestOtherAddonLeavesFeedAlone(t *testing.T) {
	ah, path := liveFeedAdmin(t, "admin:\n  name: test\nskimmer_feed:\n  enabled: false\n")
	body := `{"name":"ndb","enabled":true,"host":"ndb","port":6100,"strip_prefix":true,"rate_limit":100,"allowed_ips":["0.0.0.0/0"]}`
	code, out := doJSON(t, ah.HandleAddonProxies, "POST", "/admin/addon-proxies", body)
	if code != 201 {
		t.Fatalf("add = %d %v", code, out)
	}
	if _, has := out["skimmer_feed"]; has || ah.config.SkimmerFeedEnabled() {
		t.Fatal("another addon touched the feed")
	}
	if readSkimmerFeedSection(t, path)["enabled"] != false {
		t.Fatal("config.yaml changed")
	}
}

func TestSkimmerFeedURLFor(t *testing.T) {
	if got := skimmerFeedURLFor("skimmer", 6101); got != skimmerFeedDefaultURL {
		t.Errorf("got %q, want the default %q", got, skimmerFeedDefaultURL)
	}
	if got := skimmerFeedURLFor("::1", 80); got != "http://[::1]:80/api/feed" {
		t.Errorf("ipv6: %q", got)
	}
}
