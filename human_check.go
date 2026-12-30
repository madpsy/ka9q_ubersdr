package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The human check: with server.human_check.enabled, only people who have passed
// Cloudflare Turnstile may listen. Bypassed users are not asked.
//
// Turnstile runs in a frame from verify.ubersdr.org (ubersdr-aux/verify), whose
// service signs a statement saying that a human answered *this server's*
// challenge. This server checks the signature itself, with the public keys
// below, and hands out its own pass. A receiver needs no Cloudflare account.
//
// The service keeps statistics per receiver. This server reports how it answered,
// and the addresses it told to do the check, which are kept for 30 days. It does
// so, and reads the statistics back, with the private instance UUID, which must
// never reach a browser: the frame's address carries a one-way hash of it.
//
//	POST /connection            -> 403 human_check_required + secret + challenge
//	frame at verify.ubersdr.org -> statement(challenge), signed
//	POST /api/human/verify      -> pass, valid for pass_hours
//	POST /connection with pass  -> allowed, and the session id is admitted
//
// Challenges and passes are not stored. Both are signed with this server's own
// key, and the pass is worked out from the secret alone: asking twice gives the
// same pass, so a lost reply can be asked for again and nothing is gained by it.
//
// The KiwiSDR and WebSDR ports are not covered.
//
// approved_apps_only (human_approved.go) works with the check on or off.

const (
	humanVerifyURL = "https://verify.ubersdr.org"

	// HumanCheckRequired is the code in a /connection refusal that a client can
	// put right by showing the check.
	HumanCheckRequired = "human_check_required"

	humanSecretLife    = time.Hour        // how long one challenge can be answered
	humanApprovalLife  = 10 * time.Minute // how long an app has to collect a check done in the browser
	humanMaxApprovals  = 10000
	humanPassListeners = 4 // listeners at once on one pass
	humanProbeEvery    = time.Minute
	humanProbeFresh    = 15 * time.Second // how old the service's last good answer may be when refusing somebody
	humanProbeTimeout  = 4 * time.Second
	humanKeysEvery     = time.Hour
	humanReportEvery   = 5 * time.Minute
	humanMaxParts      = 48   // hours of counts kept while they cannot be sent
	humanMaxVisitors   = 2000 // addresses in one report; the rest are only counted
)

// The verify service's active and standby keys. Refreshed from its /keys, so
// that a key can be replaced without a release.
var humanVerifyKeys = map[string]string{
	"51e2f789a906b289": "AReg1Ssz6-20IEi_mi7OTyO81DbmWNCR_sOzeGvu5o4",
	"a9d6a07ea6b5d669": "n1DRCcsnjrgxITGRiuOwcHJFdM3lkYTdtuXV9DrixZA",
}

// HumanCheckConfig is server.human_check in config.yaml.
type HumanCheckConfig struct {
	Enabled   bool   `yaml:"enabled"`    // Only let people who pass a human check listen; bypassed users are exempt (default: false)
	VerifyURL string `yaml:"verify_url"` // The verify service (default: https://verify.ubersdr.org)
	PassHours int    `yaml:"pass_hours"` // Hours before somebody is asked again, 1-720 (default: 24)

	ApprovedAppsOnly bool   `yaml:"approved_apps_only"` // Refuse programs that are not web browsers or approved apps; see human_approved.go (default: false)
	AlsoAllow        string `yaml:"also_allow"`         // More approved apps: how their User-Agents start, with commas (default: none)
}

func (c *HumanCheckConfig) normalise() {
	if c.PassHours == 0 {
		c.PassHours = 24
	}
	if c.PassHours < 1 || c.PassHours > 720 {
		log.Printf("Warning: server.human_check.pass_hours %d out of range 1-720, using 24", c.PassHours)
		c.PassHours = 24
	}
	c.AlsoAllow = normaliseAlsoAllow(c.AlsoAllow)
	c.VerifyURL = strings.TrimRight(strings.TrimSpace(c.VerifyURL), "/")
	if c.VerifyURL == "" {
		c.VerifyURL = humanVerifyURL
	}
	if !humanURLOK(c.VerifyURL) {
		log.Printf("Warning: server.human_check.verify_url %q is not an https:// address, using %s", c.VerifyURL, humanVerifyURL)
		c.VerifyURL = humanVerifyURL
	}
}

// humanURLOK wants HTTPS, because the private instance UUID is sent there. A
// service on this machine, for testing, may do without.
func humanURLOK(s string) bool {
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.ContainsAny(s, "; '\"") {
		return false
	}
	ip := net.ParseIP(u.Hostname())
	return u.Scheme == "https" || u.Scheme == "http" && (u.Hostname() == "localhost" || ip != nil && ip.IsLoopback())
}

// HumanStatement is what the verify service signs.
type HumanStatement struct {
	Version   int    `json:"v"`
	KeyID     string `json:"kid"`
	Challenge string `json:"challenge"`
	Signature string `json:"sig"`
}

// HumanChallenge goes to a client that has to do the check.
type HumanChallenge struct {
	Secret    string `json:"secret"`     // kept by the client; what the pass is given for
	Challenge string `json:"challenge"`  // public; goes to the frame
	EmbedURL  string `json:"embed_url"`  // the frame, to which the client may add &theme=
	Origin    string `json:"origin"`     // where the frame's messages come from
	ExpiresIn int    `json:"expires_in"` // seconds
}

type humanCounts struct {
	Asked      int64 `json:"asked"`       // refused and shown the check
	Passed     int64 `json:"passed"`      // checks passed
	ByPass     int64 `json:"by_pass"`     // connections allowed with a pass
	ByPassword int64 `json:"by_password"` // ... with the bypass password
	ByAddress  int64 `json:"by_address"`  // ... from a bypassed address
	ByOutage   int64 `json:"by_outage"`   // ... because the check was down
}

// HumanCheck exists whether the setting is on or off, as it can be switched
// while the server runs.
type HumanCheck struct {
	cfg       atomic.Pointer[HumanCheckConfig]
	keyPath   string
	key       []byte        // made when the check is first turned on
	configure sync.Mutex    // held by Configure
	wake      chan struct{} // tells Run that the settings changed
	client    *http.Client
	now       func() time.Time
	instance  func() (uuid, callsign string) // the UUID may not exist yet when we start

	probing sync.Mutex // held while asking the service because of a visitor

	mu                 sync.Mutex
	keys               map[string]ed25519.PublicKey
	keysAt             time.Time            // when they were last asked for
	approved           map[string]time.Time // challenges answered in another browser, for the app to collect
	lastOK             time.Time            // last good answer from the verify service
	failing            time.Time            // since when it has not answered; zero while it does. Everybody is let in meanwhile
	suspended          bool                 // the service asks receivers to let people in
	unregistered       bool                 // the service does not know this receiver, and would refuse its visitors
	loggedUnregistered bool                 // what the log last said about that
	reported           time.Time            // when that was last tried
	counts             humanCounts
	unsent             []*humanPart
	sending            *humanBatch // the last report, if it has not got through
	programs           humanPrograms
	refused            map[string]*humanRefusal // by User-Agent
	refusedTotal       int64
}

var humanB64 = base64.RawURLEncoding

// NewHumanCheck makes the check, on or off.
func NewHumanCheck(cfg HumanCheckConfig, keyPath string, instance func() (uuid, callsign string)) (*HumanCheck, error) {
	if _, err := parseHumanKeys(humanVerifyKeys); err != nil {
		return nil, err
	}
	hc := &HumanCheck{
		keyPath: keyPath,
		wake:    make(chan struct{}, 1),
		client: &http.Client{
			Timeout: humanProbeTimeout,
			// A redirect would carry the private UUID to wherever it points.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		now:      time.Now,
		instance: instance,
		approved: make(map[string]time.Time),
	}
	hc.Configure(cfg)
	return hc, nil
}

// Configure applies the settings, at any time. Whoever is listening when the
// check is turned on goes on, and is asked when next they connect.
func (hc *HumanCheck) Configure(cfg HumanCheckConfig) {
	hc.configure.Lock()
	defer hc.configure.Unlock()
	cfg.normalise()
	old := hc.cfg.Load()
	if old != nil && *old == cfg {
		return
	}
	if cfg.Enabled && hc.key == nil {
		key, err := loadHumanKey(hc.keyPath)
		if err != nil {
			// Passes then last until the restart, which beats not starting.
			log.Printf("Human check: %v; passes will not survive a restart", err)
		}
		hc.key = key // before anybody can see that the check is on
	}
	var programs humanPrograms
	if old == nil || old.VerifyURL != cfg.VerifyURL {
		programs = hc.loadPrograms(cfg.VerifyURL)
	}
	hc.mu.Lock()
	hc.cfg.Store(&cfg)
	if old == nil || old.VerifyURL != cfg.VerifyURL {
		// What another service said, and its keys, are worth nothing here. The
		// built-in keys are ours; any other service is asked for its own.
		hc.keys, hc.keysAt = nil, time.Time{}
		if cfg.VerifyURL == humanVerifyURL {
			hc.keys, _ = parseHumanKeys(humanVerifyKeys) // which NewHumanCheck has tried
		}
		hc.programs = programs
		hc.lastOK, hc.failing, hc.reported = time.Time{}, time.Time{}, time.Time{}
		hc.suspended, hc.unregistered, hc.loggedUnregistered = false, false, false
	}
	hc.mu.Unlock()
	switch {
	case cfg.Enabled:
		log.Printf("Human check is on: listeners without a bypass must pass it (valid %d hours, checked by %s)", cfg.PassHours, cfg.VerifyURL)
	case old != nil && old.Enabled:
		log.Printf("Human check is off")
	}
	if only := cfg.ApprovedAppsOnly; only && (old == nil || !old.ApprovedAppsOnly) {
		log.Printf("Only web browsers and approved apps can connect without a bypass")
	} else if !only && old != nil && old.ApprovedAppsOnly {
		log.Printf("Programs other than web browsers and approved apps can connect again")
	}
	select {
	case hc.wake <- struct{}{}:
	default:
	}
}

// On says whether the check is on. Nothing else here works before it ever was,
// except Status, HandleStats and the pages. A nil HumanCheck is off.
func (hc *HumanCheck) On() bool { return hc != nil && hc.cfg.Load().Enabled }

// guards says whether anybody can be refused here at all: by the check, or because
// only approved apps may connect.
func (hc *HumanCheck) guards() bool {
	return hc != nil && (hc.cfg.Load().Enabled || hc.cfg.Load().ApprovedAppsOnly)
}

func (hc *HumanCheck) verifyURL() string { return hc.cfg.Load().VerifyURL }

// loadHumanKey reads the key that passes are signed with, making it first if
// there is none. A usable key is returned even with an error.
func loadHumanKey(path string) ([]byte, error) {
	key, err := os.ReadFile(path)
	if err == nil && len(key) == 32 {
		return key, nil
	}
	key = make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	// Written beside it and renamed, so a full disk cannot leave half a key.
	tmp, err := os.CreateTemp(filepath.Dir(path), ".human_check_*") // 0600
	if err != nil {
		return key, fmt.Errorf("could not save key: %w", err)
	}
	_, werr := tmp.Write(key)
	if err := errors.Join(werr, tmp.Close()); err != nil {
		os.Remove(tmp.Name())
		return key, fmt.Errorf("could not save key: %w", err)
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		os.Remove(tmp.Name())
		return key, fmt.Errorf("could not save key: %w", err)
	}
	return key, nil
}

func (hc *HumanCheck) mac(purpose string, data []byte) []byte {
	m := hmac.New(sha256.New, hc.key)
	m.Write([]byte(purpose))
	m.Write([]byte{0})
	m.Write(data)
	return m.Sum(nil)
}

// --- challenge and pass ---------------------------------------------------

const humanSecretLen = 16 + 8 + 16 // random, time made, MAC

func humanChallengeFor(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return humanB64.EncodeToString(sum[:])
}

// newChallenge makes a challenge for the visitor at ip.
func (hc *HumanCheck) newChallenge(ip string) HumanChallenge {
	b := make([]byte, 24, humanSecretLen)
	rand.Read(b[:16]) // never fails
	binary.BigEndian.PutUint64(b[16:], uint64(hc.now().Unix()))
	secret := humanB64.EncodeToString(append(b, hc.mac("secret", b)[:16]...))
	c := humanChallengeFor(secret)
	return HumanChallenge{
		Secret:    secret,
		Challenge: c,
		EmbedURL:  hc.embedURL(c, ip),
		Origin:    hc.verifyURL(),
		ExpiresIn: int(humanSecretLife.Seconds()),
	}
}

func (hc *HumanCheck) embedURL(challenge, ip string) string {
	u := hc.verifyURL() + "/embed?c=" + challenge
	if uuid, _ := hc.instance(); uuid != "" {
		u += "&i=" + humanInstanceTag(uuid) + "&v=" + hc.visitorLabel(ip)
	}
	return u
}

// humanInstanceTag stands for this receiver where a browser can see it. It must
// match instanceTag in ubersdr-aux/verify.
func humanInstanceTag(uuid string) string {
	sum := sha256.Sum256([]byte("ubersdr-human-instance\n" + strings.ToLower(uuid)))
	return humanB64.EncodeToString(sum[:16])
}

var (
	errHumanSecret  = errors.New("not a challenge from this receiver")
	errHumanExpired = errors.New("the check took too long")
)

// openSecret says when a secret was made, if this server made it.
func (hc *HumanCheck) openSecret(secret string) (time.Time, error) {
	b, err := humanB64.DecodeString(secret)
	if err != nil || len(b) != humanSecretLen || !hmac.Equal(b[24:], hc.mac("secret", b[:24])[:16]) {
		return time.Time{}, errHumanSecret
	}
	made := time.Unix(int64(binary.BigEndian.Uint64(b[16:24])), 0)
	if hc.now().Sub(made) > humanSecretLife {
		return time.Time{}, errHumanExpired
	}
	return made, nil
}

const humanPassLen = 16 + 8 + 32 // id, expiry, MAC

// passFor works out the pass for an answered secret.
func (hc *HumanCheck) passFor(secret string, made time.Time) (string, time.Time) {
	// Counted from the end of the secret's life, so that nobody gets less than
	// pass_hours however long they took.
	expires := made.Add(humanSecretLife + hc.passLife())
	id := sha256.Sum256([]byte(secret))
	b := binary.BigEndian.AppendUint64(append(make([]byte, 0, humanPassLen), id[:16]...), uint64(expires.Unix()))
	return humanB64.EncodeToString(append(b, hc.mac("pass", b)...)), expires
}

func (hc *HumanCheck) passLife() time.Duration {
	return time.Duration(hc.cfg.Load().PassHours) * time.Hour
}

// passID returns the id of a valid pass, or "".
func (hc *HumanCheck) passID(pass string) string {
	b, err := humanB64.DecodeString(pass)
	if err != nil || len(b) != humanPassLen || !hmac.Equal(b[24:], hc.mac("pass", b[:24])) {
		return ""
	}
	left := time.Unix(int64(binary.BigEndian.Uint64(b[16:24])), 0).Sub(hc.now())
	// Too long left means pass_hours was cut, or the clock was once far ahead.
	if left <= 0 || left > hc.passLife()+2*humanSecretLife {
		return ""
	}
	return hex.EncodeToString(b[:16])
}

// cookieName is per receiver, because cookies are shared by every port of a host.
func (hc *HumanCheck) cookieName() string {
	return "ubersdr_human_" + hex.EncodeToString(hc.mac("cookie", nil)[:4])
}

// --- the statement --------------------------------------------------------

func parseHumanKeys(in map[string]string) (map[string]ed25519.PublicKey, error) {
	keys := make(map[string]ed25519.PublicKey, len(in))
	for id, k := range in {
		pub, err := humanB64.DecodeString(k)
		if err != nil || len(pub) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("bad human check key %s", id)
		}
		keys[id] = pub
	}
	return keys, nil
}

func humanSignedBytes(s HumanStatement) []byte {
	return []byte("ubersdr-human\n1\n" + s.KeyID + "\n" + s.Challenge)
}

func (hc *HumanCheck) verifyStatement(s HumanStatement) error {
	hc.mu.Lock()
	pub, ok := hc.keys[s.KeyID]
	stale := hc.now().Sub(hc.keysAt) >= humanProbeFresh
	hc.mu.Unlock()
	if !ok && stale && hc.refreshKeys(context.Background()) == nil {
		// The service has changed its key since we last asked.
		hc.mu.Lock()
		pub, ok = hc.keys[s.KeyID]
		hc.mu.Unlock()
	}
	if s.Version != 1 || !ok {
		return errors.New("unknown statement version or key")
	}
	sig, err := humanB64.DecodeString(s.Signature)
	if err != nil || !ed25519.Verify(pub, humanSignedBytes(s), sig) {
		return errors.New("bad statement signature")
	}
	return nil
}

// --- is the verify service up? --------------------------------------------

// Run keeps watching the verify service, mostly to notice it coming back.
func (hc *HumanCheck) Run(ctx context.Context) {
	for {
		if !hc.guards() {
			select {
			case <-ctx.Done():
				return
			case <-hc.wake:
			}
			continue
		}
		hc.tick(ctx)
		hc.mu.Lock()
		keysDue, wait := hc.On() && hc.now().Sub(hc.keysAt) >= humanKeysEvery, humanProbeEvery
		if !hc.failing.IsZero() {
			wait = humanProbeFresh
		}
		hc.mu.Unlock()
		if keysDue {
			if err := hc.refreshKeys(ctx); err != nil {
				log.Printf("Human check: keeping the current keys: %v", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-hc.wake:
		case <-time.After(wait):
		}
	}
}

// tick asks how the verify service is, and reports to it when that is due. It
// serves only receivers that the collector knows, and a report is what makes it
// look us up. So an unregistered one reports at once and every minute: a new one
// becomes known when its start-up report has reached the collector. With the check
// off there is nothing else to report, and only the list of approved apps to get.
func (hc *HumanCheck) tick(ctx context.Context) {
	defer hc.logUnregistered()
	hc.probe(ctx)
	hc.refreshPrograms(ctx)
	hc.mu.Lock()
	unregistered := hc.unregistered
	due := hc.failing.IsZero() && !hc.lastOK.IsZero() && !hc.suspended &&
		(unregistered || hc.On() && hc.now().Sub(hc.reported) >= humanReportEvery)
	if due {
		hc.reported = hc.now() // the next one makes up for one that fails
	}
	hc.mu.Unlock()
	if !due {
		return
	}
	err := hc.report(ctx)
	var status humanStatusError
	refused := errors.As(err, &status) && status.code == http.StatusForbidden
	if err != nil && !(refused && unregistered) { // which logUnregistered says
		log.Printf("Human check: could not report statistics: %v", err)
	}
	if refused != unregistered { // at once, as visitors are sent there or not because of it
		hc.probe(ctx)
	}
}

// logUnregistered is for the end of a tick: a receiver that is new to the service
// is only known to it after the report, a moment after the first probe said no.
func (hc *HumanCheck) logUnregistered() {
	hc.mu.Lock()
	defer hc.mu.Unlock()
	if hc.unregistered == hc.loggedUnregistered || !hc.failing.IsZero() {
		return
	}
	hc.loggedUnregistered = hc.unregistered
	switch {
	case hc.unregistered && hc.On():
		log.Printf("Human check: this receiver is not registered with UberSDR's instance collector yet, letting everybody in")
	case hc.unregistered:
		log.Printf("Human check: this receiver is not registered with UberSDR's instance collector yet, keeping the list of approved apps we have")
	default:
		log.Printf("Human check: this receiver is registered")
	}
}

// openToAll says that nobody can be asked just now, so everybody is let in. Our
// verify service being down must never be why somebody cannot listen, so nobody
// is refused unless it has given a good answer in the last few seconds. This
// server asks for itself: a visitor who says it is broken cannot be believed.
func (hc *HumanCheck) openToAll() bool {
	if !hc.On() {
		return true
	}
	if open, fresh := hc.openNow(); open || fresh {
		return open
	}
	hc.probing.Lock() // one at a time; the others wait for its answer
	defer hc.probing.Unlock()
	if open, fresh := hc.openNow(); open || fresh {
		return open
	}
	hc.probe(context.Background()) // not the visitor's, who may leave
	open, _ := hc.openNow()
	return open
}

func (hc *HumanCheck) openNow() (open, fresh bool) {
	hc.mu.Lock()
	defer hc.mu.Unlock()
	return hc.suspended || hc.unregistered || !hc.failing.IsZero(), !hc.lastOK.IsZero() && hc.now().Sub(hc.lastOK) < humanProbeFresh
}

// humanPart is what happened in one hour and has not been reported yet.
type humanPart struct {
	at       time.Time // of the last of it
	counts   humanCounts
	visitors map[string]*humanVisitor // by label
}

// humanVisitor is somebody who was told to do the check.
type humanVisitor struct {
	Label  string `json:"visitor"` // which the frame's address carries too
	IP     string `json:"ip"`      // or an IPv6 /64
	Client string `json:"client"`  // User-Agent
	Asked  int64  `json:"asked"`
}

type humanBatch struct {
	id    string
	parts []*humanPart
}

func (hc *HumanCheck) partLocked() *humanPart {
	now := hc.now()
	if n := len(hc.unsent); n > 0 && hc.unsent[n-1].at.Truncate(time.Hour).Equal(now.Truncate(time.Hour)) {
		hc.unsent[n-1].at = now
		return hc.unsent[n-1]
	}
	if len(hc.unsent) >= humanMaxParts {
		hc.unsent = hc.unsent[1:]
	}
	p := &humanPart{at: now, visitors: make(map[string]*humanVisitor)}
	hc.unsent = append(hc.unsent, p)
	return p
}

func (hc *HumanCheck) count(f func(*humanCounts)) {
	hc.mu.Lock()
	defer hc.mu.Unlock()
	f(&hc.counts)
	f(&hc.partLocked().counts)
}

// countAsked notes who was told to do the check. Scripts never open it, so this
// is the only record of where they come from.
func (hc *HumanCheck) countAsked(ip, userAgent string) {
	hc.count(func(c *humanCounts) { c.Asked++ })
	if net.ParseIP(ip) == nil {
		return
	}
	label := hc.visitorLabel(ip)
	hc.mu.Lock()
	defer hc.mu.Unlock()
	p := hc.partLocked()
	v := p.visitors[label]
	if v == nil {
		all := 0
		for _, p := range hc.unsent {
			all += len(p.visitors)
		}
		if all >= humanMaxVisitors {
			return
		}
		v = &humanVisitor{Label: label, IP: bypassGuessKey(ip)}
		p.visitors[label] = v
	}
	v.Asked++
	v.Client = strings.ToValidUTF8(userAgent[:min(len(userAgent), 400)], "")
}

// visitorLabel stands for an address where the verify service sees it, so that
// it can tell who was asked and never came. The address itself will not do: a
// visitor may use IPv6 for this server and IPv4 for that one.
func (hc *HumanCheck) visitorLabel(ip string) string {
	return humanB64.EncodeToString(hc.mac("visitor", []byte(bypassGuessKey(ip)))[:9])
}

// report sends what has not been sent yet. A batch keeps its id until it gets
// through, and the service counts an id once, so nothing is lost or doubled by
// a bad connection.
func (hc *HumanCheck) report(ctx context.Context) error {
	uuid, callsign := hc.instance()
	if uuid == "" {
		return nil
	}
	type part struct {
		Age      int64           `json:"age"` // seconds ago, as this clock may be wrong
		Counts   humanCounts     `json:"counts"`
		Visitors []*humanVisitor `json:"visitors,omitempty"`
	}
	hc.mu.Lock()
	if hc.sending == nil {
		hc.sending = &humanBatch{id: rand.Text(), parts: hc.unsent}
		hc.unsent = nil
	}
	batch := hc.sending
	parts := make([]part, 0, len(batch.parts))
	for _, p := range batch.parts {
		age := int64(hc.now().Sub(p.at).Seconds())
		if age < 0 { // the clock went back
			age = 0
		}
		if age > humanMaxParts*3600 {
			continue
		}
		o := part{Age: age, Counts: p.counts}
		for _, v := range p.visitors {
			o.Visitors = append(o.Visitors, v)
		}
		parts = append(parts, o)
	}
	hc.mu.Unlock()

	body, err := json.Marshal(map[string]any{"batch": batch.id, "callsign": callsign, "version": Version, "parts": parts})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, hc.verifyURL()+"/instance/report", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Instance-Secret", uuid)
	err = hc.do(req, &struct{}{})
	var status humanStatusError
	if err == nil || errors.As(err, &status) && status.code == http.StatusBadRequest { // it never will get through
		hc.mu.Lock()
		hc.sending = nil
		hc.mu.Unlock()
	}
	return err
}

type humanStatusError struct {
	path string
	code int
}

func (e humanStatusError) Error() string { return fmt.Sprintf("%s answered %d", e.path, e.code) }

// HandleStats is GET /admin/human-check/stats?days=30: what the service has
// counted for this receiver, as it gives it.
func (hc *HumanCheck) HandleStats(w http.ResponseWriter, r *http.Request) {
	if hc == nil {
		humanError(w, http.StatusNotFound, "off")
		return
	}
	days := 30
	if d := r.URL.Query().Get("days"); d != "" {
		n, err := strconv.Atoi(d)
		if err != nil || !slices.Contains([]int{1, 7, 30, 90, 365}, n) { // what the service offers
			humanError(w, http.StatusBadRequest, "bad_days")
			return
		}
		days = n
	}
	uuid, _ := hc.instance()
	if uuid == "" {
		humanError(w, http.StatusConflict, "no_instance_uuid")
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, hc.verifyURL()+"/instance/stats?days="+strconv.Itoa(days), nil)
	if err != nil {
		humanError(w, http.StatusInternalServerError, "request")
		return
	}
	req.Header.Set("X-Instance-Secret", uuid)
	var stats json.RawMessage
	if err := hc.do(req, &stats); err != nil {
		var status humanStatusError
		if errors.As(err, &status) && status.code == http.StatusForbidden {
			humanError(w, http.StatusConflict, "unregistered")
			return
		}
		log.Printf("Human check: could not fetch statistics: %v", err)
		humanError(w, http.StatusBadGateway, "unavailable")
		return
	}
	humanJSON(w, http.StatusOK, stats)
}

func (hc *HumanCheck) get(ctx context.Context, path string, into any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, hc.verifyURL()+path, nil)
	if err != nil {
		return err
	}
	return hc.do(req, into)
}

func (hc *HumanCheck) do(req *http.Request, into any) error {
	resp, err := hc.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return humanStatusError{req.URL.Path, resp.StatusCode}
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 256<<10)).Decode(into)
}

func (hc *HumanCheck) probe(ctx context.Context) {
	var health struct {
		Status   string `json:"status"`
		Suspend  bool   `json:"suspend"`
		Known    *bool  `json:"known"`
		Programs string `json:"programs"` // version of the list of approved apps
	}
	path := "/health"
	uuid, _ := hc.instance()
	if uuid != "" {
		path += "?i=" + humanInstanceTag(uuid)
	}
	service := hc.verifyURL()
	err := hc.get(ctx, path, &health)
	if err == nil && health.Status != "ok" {
		err = fmt.Errorf("status %q", health.Status)
	}
	if ctx.Err() != nil {
		return
	}

	hc.mu.Lock()
	defer hc.mu.Unlock()
	if hc.verifyURL() != service {
		return // changed meanwhile
	}
	now := hc.now()
	if err != nil {
		if hc.failing.IsZero() {
			hc.failing = now
			meanwhile := "letting everybody in"
			if !hc.On() {
				meanwhile = "keeping the list of approved apps we have"
			}
			log.Printf("Human check: the verify service is not answering, %s: %v", meanwhile, err)
		}
		return
	}
	if !hc.failing.IsZero() {
		log.Printf("Human check: the verify service is answering again")
	}
	if health.Suspend != hc.suspended {
		log.Printf("Human check: suspended by the verify service: %v", health.Suspend)
	}
	// It would refuse our visitors if it does not know us, so they are let in.
	unregistered := uuid == "" || health.Known != nil && !*health.Known
	hc.failing, hc.lastOK, hc.suspended, hc.unregistered = time.Time{}, now, health.Suspend, unregistered
	hc.programs.wanted = health.Programs
}

func (hc *HumanCheck) refreshKeys(ctx context.Context) error {
	hc.mu.Lock()
	hc.keysAt = hc.now()
	hc.mu.Unlock()
	var body struct {
		Keys     map[string]string `json:"keys"`
		TestMode bool              `json:"test_mode"`
	}
	service := hc.verifyURL()
	if err := hc.get(ctx, "/keys", &body); err != nil {
		return err
	}
	keys, err := parseHumanKeys(body.Keys)
	if err != nil {
		return err
	}
	if len(keys) == 0 || body.TestMode {
		return errors.New("the verify service offered no usable keys")
	}
	hc.mu.Lock()
	defer hc.mu.Unlock()
	if hc.verifyURL() == service { // not changed meanwhile
		hc.keys = keys
	}
	return nil
}

// --- who may listen -------------------------------------------------------

// allow decides for /connection, and says which pass the session id is admitted
// under ("" for one that needed none). It is asked only once the client has
// passed every other test, so that nobody does a check for a full receiver.
func (hc *HumanCheck) allow(r *http.Request, sm *SessionManager, clientIP, userSessionID, pass string, passwordOK bool) (passID string, ok bool) {
	switch {
	case passwordOK:
		hc.count(func(c *humanCounts) { c.ByPassword++ })
		return "", true
	case sm.humanBypassed(r, clientIP):
		hc.count(func(c *humanCounts) { c.ByAddress++ })
		return "", true
	case hc.openToAll():
		hc.count(func(c *humanCounts) { c.ByOutage++ })
		return "", true
	}

	passes := []string{pass}
	if c, err := r.Cookie(hc.cookieName()); err == nil {
		passes = append(passes, c.Value)
	}
	for _, p := range passes {
		if id := hc.passID(p); id != "" && sm.humanPassHasRoom(id, userSessionID) {
			hc.count(func(c *humanCounts) { c.ByPass++ })
			return id, true
		}
	}

	// A pass that ran out while somebody was listening must not cut them off
	// when their connection drops and comes back.
	if id, ok := sm.humanAdmission(userSessionID); ok {
		return id, true
	}

	hc.countAsked(clientIP, r.UserAgent())
	return "", false
}

// humanBypassed reports whether an address is let in without any check.
func (sm *SessionManager) humanBypassed(r *http.Request, clientIP string) bool {
	server := &sm.config.Server
	return !clientIPUncertain(r, clientIP) && (server.IsIPTimeoutBypassed(clientIP, "") ||
		sm.config.InstanceReporting.IsInstanceReporter(clientIP) || server.isAddonContainerIP(clientIP))
}

// clientIPUncertain reports whether a proxy may be hiding the visitor's address.
// They would then all seem to come from the local network, which is bypassed by
// default, and the check would quietly apply to nobody.
func clientIPUncertain(r *http.Request, clientIP string) bool {
	if cf := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cf != "" && cf != clientIP {
		return true
	}
	source := r.RemoteAddr
	if host, _, err := net.SplitHostPort(source); err == nil {
		source = host
	}
	if globalConfig != nil && (globalConfig.InstanceReporting.IsTunnelServer(source) || globalConfig.Server.IsTrustedProxy(source)) {
		return clientIP == source // it did not say who it was forwarding
	}
	for _, h := range []string{"X-Forwarded-For", "X-Real-IP", "Forwarded"} {
		if r.Header.Get(h) != "" {
			return true
		}
	}
	return false
}

// isAddonContainerIP reports whether ip is one of this server's own addons.
func (sc *ServerConfig) isAddonContainerIP(ip string) bool {
	for _, name := range sc.addonContainerNames() {
		if !sc.IsProxyContainerName(name) && sc.IsContainerIP(ip, name) {
			return true
		}
	}
	return false
}

// SetHumanCheck provides the check, which is on or off. Call it before serving.
func (sm *SessionManager) SetHumanCheck(hc *HumanCheck) {
	sm.mu.Lock()
	sm.humanCheck = hc
	sm.mu.Unlock()
}

// humanUnchecked takes the place of a pass where only approved_apps_only is on. It
// is worth nothing once the check itself is.
const humanUnchecked = "unchecked"

// admitHuman records that a session id may listen. It is forgotten along with
// the id's User-Agent, five minutes after its last session ends.
func (sm *SessionManager) admitHuman(userSessionID, passID string) {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	if sm.humanAdmitted == nil {
		sm.humanAdmitted = make(map[string]string)
	}
	sm.humanAdmitted[userSessionID] = passID
}

// humanAdmission says whether a session id may still listen, and on which pass.
func (sm *SessionManager) humanAdmission(userSessionID string) (passID string, ok bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	passID, ok = sm.humanAdmitted[userSessionID]
	return passID, ok && passID != humanUnchecked && sm.humanPassHasRoomLocked(passID, userSessionID)
}

func (sm *SessionManager) humanPassHasRoom(passID, userSessionID string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return sm.humanPassHasRoomLocked(passID, userSessionID)
}

// humanPassHasRoomLocked keeps one answered check from feeding many clients.
// Only live listeners count, so reloading a page costs nothing.
func (sm *SessionManager) humanPassHasRoomLocked(passID, userSessionID string) bool {
	if passID == "" {
		return true
	}
	others := make(map[string]struct{})
	for _, s := range sm.sessions {
		if s.UserSessionID == userSessionID {
			return true // already listening
		}
		if sm.humanAdmitted[s.UserSessionID] == passID {
			others[s.UserSessionID] = struct{}{}
		}
	}
	return len(others) < humanPassListeners
}

// The wording makes v2 ask /connection again, which then offers the check.
var errHumanNotAdmitted = errors.New("Invalid session. Please refresh the page and try again.")

// checkHumanLocked is the second line behind /connection: no session is made
// for a client that was not admitted there, whatever path it came by. Internal
// sessions have no address, and the KiwiSDR and WebSDR ports, which are not
// covered, make ids of their own that no client can present as a UUID.
func (sm *SessionManager) checkHumanLocked(clientIP, userSessionID string) error {
	if !sm.humanCheck.guards() || clientIP == "" || userSessionID != "" && !isValidUUID(userSessionID) {
		return nil
	}
	passID, ok := sm.humanAdmitted[userSessionID]
	if !ok || sm.humanCheck.On() && (passID == humanUnchecked || !sm.humanPassHasRoomLocked(passID, userSessionID)) {
		return errHumanNotAdmitted
	}
	return nil
}

// HumanAdmitted reports whether a session id may use a feed that makes no
// session, such as the DX cluster and chat.
func (sm *SessionManager) HumanAdmitted(clientIP, userSessionID string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return sm.checkHumanLocked(clientIP, userSessionID) == nil
}

// --- endpoints ------------------------------------------------------------

func humanJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func humanError(w http.ResponseWriter, status int, code string) {
	humanJSON(w, status, map[string]string{"error": code})
}

// readHumanRequest returns false when it has already answered.
func readHumanRequest(w http.ResponseWriter, r *http.Request, into any) bool {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		humanError(w, http.StatusMethodNotAllowed, "method")
		return false
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(into); err != nil {
		humanError(w, http.StatusBadRequest, "bad_request")
		return false
	}
	return true
}

// HandleVerify is POST /api/human/verify. With a statement it exchanges it for
// a pass. Without one it says whether the check was done in another browser,
// which is what an app asks while it waits: 202 until then. On any 200 the
// client asks /connection again, with the pass if there is one.
func (hc *HumanCheck) HandleVerify(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Secret    string          `json:"secret"`
		Statement *HumanStatement `json:"statement"`
	}
	if !readHumanRequest(w, r, &req) {
		return
	}
	if !hc.On() { // turned off while somebody was at it
		humanJSON(w, http.StatusOK, map[string]bool{"not_needed": true})
		return
	}
	made, err := hc.openSecret(req.Secret)
	if errors.Is(err, errHumanExpired) {
		humanError(w, http.StatusGone, "expired")
		return
	}
	if err != nil {
		humanError(w, http.StatusBadRequest, "bad_secret")
		return
	}
	challenge := humanChallengeFor(req.Secret)
	if s := req.Statement; s != nil {
		if s.Challenge != challenge {
			humanError(w, http.StatusForbidden, "bad_statement")
			return
		}
		if err := hc.verifyStatement(*s); err != nil {
			log.Printf("Human check: refused a statement from %s: %v", getClientIP(r), err)
			humanError(w, http.StatusForbidden, "bad_statement")
			return
		}
	} else if handover, _ := hc.checkProgram(r); !handover && hc.ApprovedAppsOnly() {
		// Browsers do the check themselves, so this only says that it is one.
		humanError(w, http.StatusForbidden, ProgramNotApproved)
		return
	} else if !hc.isApproved(challenge) {
		if hc.openToAll() {
			humanJSON(w, http.StatusOK, map[string]bool{"not_needed": true})
			return
		}
		humanJSON(w, http.StatusAccepted, map[string]bool{"pending": true})
		return
	}

	pass, expires := hc.passFor(req.Secret, made)
	left := int(expires.Sub(hc.now()).Seconds())
	hc.count(func(c *humanCounts) { c.Passed++ })
	// The cookie is for the older pages, which each ask /connection themselves.
	http.SetCookie(w, &http.Cookie{
		Name: hc.cookieName(), Value: pass, Path: "/", MaxAge: left,
		HttpOnly: true, SameSite: http.SameSiteLaxMode,
		Secure: r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"),
	})
	humanJSON(w, http.StatusOK, map[string]any{"pass": pass, "expires_in": left})
}

// HandleApprove is POST /api/human/approve: the /human page, open in the system
// browser, hands in the statement for an app that holds the secret.
func (hc *HumanCheck) HandleApprove(w http.ResponseWriter, r *http.Request) {
	var s HumanStatement
	if !readHumanRequest(w, r, &s) {
		return
	}
	if !hc.On() {
		humanJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	if err := hc.verifyStatement(s); err != nil {
		humanError(w, http.StatusForbidden, "bad_statement")
		return
	}
	hc.mu.Lock()
	defer hc.mu.Unlock()
	now := hc.now()
	for c, at := range hc.approved {
		if now.Sub(at) > humanApprovalLife {
			delete(hc.approved, c)
		}
	}
	if len(hc.approved) >= humanMaxApprovals {
		humanError(w, http.StatusServiceUnavailable, "busy")
		return
	}
	hc.approved[s.Challenge] = now
	humanJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (hc *HumanCheck) isApproved(challenge string) bool {
	hc.mu.Lock()
	defer hc.mu.Unlock()
	at, ok := hc.approved[challenge]
	return ok && hc.now().Sub(at) <= humanApprovalLife
}

// HumanCheckStatus is GET /admin/human-check.
type HumanCheckStatus struct {
	Enabled       bool        `json:"enabled"`
	Active        bool        `json:"active"`                  // false while everybody is let in because the check is down
	Suspended     bool        `json:"suspended"`               // the verify service asked for that
	Unregistered  bool        `json:"unregistered"`            // the collector does not know this receiver (yet)
	LastContact   *time.Time  `json:"last_contact,omitempty"`  // with the verify service
	FailingSince  *time.Time  `json:"failing_since,omitempty"` // it has not answered since
	PassHours     int         `json:"pass_hours"`
	VerifyURL     string      `json:"verify_url"`
	Since         time.Time   `json:"since"` // what the counts are counted from
	Counts        humanCounts `json:"counts"`
	UncoveredKiwi bool        `json:"uncovered_kiwisdr"` // these ports let anybody in
	UncoveredWeb  bool        `json:"uncovered_websdr"`

	Programs *HumanProgramsStatus `json:"programs,omitempty"`
}

func (hc *HumanCheck) Status(server *ServerConfig) HumanCheckStatus {
	st := HumanCheckStatus{
		Since:         StartTime,
		UncoveredKiwi: server.EnableKiwiSDR, UncoveredWeb: server.EnableWebSDR,
	}
	if hc == nil {
		return st
	}
	cfg := hc.cfg.Load()
	st.PassHours, st.VerifyURL = cfg.PassHours, cfg.VerifyURL
	open, _ := hc.openNow()
	hc.mu.Lock()
	defer hc.mu.Unlock()
	st.Programs = hc.programsStatusLocked(cfg)
	if cfg.Enabled {
		st.Enabled, st.Active, st.Counts = true, !open, hc.counts
	} else if !cfg.ApprovedAppsOnly {
		return st
	}
	st.Suspended, st.Unregistered = hc.suspended, hc.unregistered
	if t := hc.lastOK; !t.IsZero() {
		st.LastContact = &t
	}
	if t := hc.failing; !t.IsZero() {
		st.FailingSince = &t
	}
	return st
}

//go:embed human_check.html
var humanPageHTML string

var humanPageTmpl = template.Must(template.New("human").Parse(humanPageHTML))

// HandlePage is GET /human. With ?next= it does the check for the older pages
// and goes back to them. With ?c= it does it for an app that is waiting, and
// needs a click first, so that a stray link cannot approve somebody else.
func (hc *HumanCheck) HandlePage(w http.ResponseWriter, r *http.Request, callsign, name string) {
	title, name := strings.TrimSpace(callsign), strings.TrimSpace(name)
	if title == "" {
		title, name = name, ""
	}
	if title == "" {
		title = "UberSDR"
	}
	if strings.EqualFold(title, name) {
		name = ""
	}
	data := struct {
		Title, Name, Nonce, Secret, Challenge, Embed, Origin, Next string
		Handoff                                                    bool
	}{Title: title, Name: name, Nonce: rand.Text(), Origin: hc.verifyURL()}

	ancestors := "'self'"
	if c := r.URL.Query().Get("c"); c != "" {
		if b, err := humanB64.DecodeString(c); err != nil || len(b) != sha256.Size {
			http.Error(w, "This link is not complete. Please go back to the app and try again.", http.StatusBadRequest)
			return
		}
		if !hc.On() {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			fmt.Fprintln(w, "This receiver no longer needs the check. Please go back to the app.")
			return
		}
		data.Handoff, data.Challenge, data.Embed = true, c, hc.embedURL(c, getClientIP(r))
		ancestors = "'none'"
	} else if next := humanNext(r.URL.Query().Get("next")); hc.openToAll() {
		http.Redirect(w, r, next, http.StatusFound)
		return
	} else {
		n := hc.newChallenge(getClientIP(r))
		data.Secret, data.Challenge, data.Embed = n.Secret, n.Challenge, n.EmbedURL
		data.Next = next
	}

	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+data.Nonce+"'; style-src 'unsafe-inline'; "+
		"connect-src 'self'; frame-src "+data.Origin+"; base-uri 'none'; form-action 'self'; frame-ancestors "+ancestors)
	if err := humanPageTmpl.Execute(w, data); err != nil {
		log.Printf("Human check: page: %v", err)
	}
}

// humanNext keeps ?next= on this receiver.
func humanNext(next string) string {
	u, err := url.Parse(next)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil || !strings.HasPrefix(next, "/") ||
		strings.HasPrefix(next, "//") || strings.ContainsAny(next, "\\\t\r\n") || u.Path == "/human" {
		return "/"
	}
	return next
}
