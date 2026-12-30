package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"html"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

type websdrChseq struct {
	mu      sync.Mutex
	current int
}

func newWebSDRChseq() *websdrChseq { return &websdrChseq{current: 3} }

func (c *websdrChseq) bump() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.current += 2
	return c.current
}

func (c *websdrChseq) get() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.current
}

const websdrChatSlots = 20

type websdrChatMsg struct {
	text  string
	chseq int
}

type websdrChatStore struct {
	mu   sync.Mutex
	msgs [websdrChatSlots]websdrChatMsg
	head int
	last time.Time
}

func (cs *websdrChatStore) add(name, text string, seq int) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	now := time.Now().UTC()
	var formatted string
	if now.Sub(cs.last) > 6*time.Hour || now.Day() != cs.last.Day() {
		formatted = fmt.Sprintf("%02d%02d %02d%02dz %s: %s\n",
			now.Day(), int(now.Month()), now.Hour(), now.Minute(), name, text)
	} else {
		formatted = fmt.Sprintf("%02d%02dz %s: %s\n",
			now.Hour(), now.Minute(), name, text)
	}
	cs.last = now
	cs.msgs[cs.head] = websdrChatMsg{text: formatted, chseq: seq}
	cs.head = (cs.head + 1) % websdrChatSlots
}

func (cs *websdrChatStore) since(clientChseq int) []string {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	var out []string
	for i := 0; i < websdrChatSlots; i++ {
		m := cs.msgs[i]
		if m.text != "" && m.chseq > clientChseq {
			out = append(out, m.text)
		}
	}
	return out
}

func (cs *websdrChatStore) all() []string {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	var out []string
	for i := 0; i < websdrChatSlots; i++ {
		idx := (cs.head + i) % websdrChatSlots
		if cs.msgs[idx].text != "" {
			out = append(out, cs.msgs[idx].text)
		}
	}
	return out
}

// websdrClientIdentity is the placeholder identity recorded for a WebSDR client
// that has not named itself with "/~~param?name=". It is what SetUserAgent
// stores, what the admin session list shows, and what a User-Agent ban pattern is
// matched against for this protocol — see clientIdentityBan.
const websdrClientIdentity = "WebSDR Client"

// websdrUserEntry tracks per-user state for uu_chseq incremental updates (FEAT-11).
type websdrUserEntry struct {
	sessionID string
	username  string
	clientIP  string
	tuneKHz   float64
	band      int
	uuChseq   int
}

// WebSDRHandler handles all WebSDR protocol connections on the dedicated port.
type WebSDRHandler struct {
	sessions          *SessionManager
	audioReceiver     *AudioReceiver
	config            *Config
	ipBanManager      *IPBanManager
	noiseFloorMonitor *NoiseFloorMonitor

	chseq        *websdrChseq
	chat         *websdrChatStore
	configSerial int32

	histogram    [24]int32
	histogramMu  sync.Mutex
	histLastHour int

	audioUserCount int32

	// Throughput counters for the stats display (WebSDR-specific).
	// Incremented atomically; swapped to 0 on each /~~othersjj poll.
	statAudioBytes int64
	statWFBytes    int64
	statHTTPBytes  int64
	statLastReset  int64 // Unix nanoseconds of last swap

	users   map[string]*websdrUserEntry
	usersMu sync.RWMutex

	sysopMaxUsers int
	sysopSkipMute int
	wfTextRows    [][]byte
	wfTextMu      sync.Mutex

	trustLocalhost bool
	trustLocalNet  bool
	trustIPs       []string
}

func NewWebSDRHandler(
	sessions *SessionManager,
	audioReceiver *AudioReceiver,
	config *Config,
	ipBanManager *IPBanManager,
	noiseFloorMonitor *NoiseFloorMonitor,
) *WebSDRHandler {
	h := &WebSDRHandler{
		sessions:          sessions,
		audioReceiver:     audioReceiver,
		config:            config,
		ipBanManager:      ipBanManager,
		noiseFloorMonitor: noiseFloorMonitor,
		chseq:             newWebSDRChseq(),
		chat:              &websdrChatStore{},
		configSerial:      int32(time.Now().Unix()),
		users:             make(map[string]*websdrUserEntry),
		trustLocalhost:    true,
		statLastReset:     time.Now().UnixNano(),
	}
	go h.histogramLoop()
	return h
}

func (h *WebSDRHandler) histogramLoop() {
	for {
		now := time.Now()
		hour := now.Hour()
		h.histogramMu.Lock()
		if hour != h.histLastHour {
			h.histLastHour = hour
			atomic.StoreInt32(&h.histogram[hour], atomic.LoadInt32(&h.audioUserCount))
		}
		h.histogramMu.Unlock()
		time.Sleep(time.Minute)
	}
}

func (h *WebSDRHandler) registerUser(entry *websdrUserEntry) {
	h.usersMu.Lock()
	h.users[entry.sessionID] = entry
	h.usersMu.Unlock()
}

// unregisterUser removes entry, unless the page has reconnected its audio and a
// newer entry already stands under the same id.
func (h *WebSDRHandler) unregisterUser(entry *websdrUserEntry) {
	h.usersMu.Lock()
	if h.users[entry.sessionID] == entry {
		delete(h.users, entry.sessionID)
	}
	h.usersMu.Unlock()
}

func (h *WebSDRHandler) getUsers() []*websdrUserEntry {
	h.usersMu.RLock()
	defer h.usersMu.RUnlock()
	out := make([]*websdrUserEntry, 0, len(h.users))
	for _, u := range h.users {
		cp := *u
		out = append(out, &cp)
	}
	return out
}

func (h *WebSDRHandler) isTrustedIP(ip string) bool {
	if host, _, err := net.SplitHostPort(ip); err == nil {
		ip = host
	}
	if h.trustLocalhost && (ip == "127.0.0.1" || ip == "::1") {
		return true
	}
	if h.trustLocalNet {
		if strings.HasPrefix(ip, "10.") || strings.HasPrefix(ip, "192.168.") {
			return true
		}
		if strings.HasPrefix(ip, "172.") {
			parts := strings.Split(ip, ".")
			if len(parts) >= 2 {
				second, _ := strconv.Atoi(parts[1])
				if second >= 16 && second <= 31 {
					return true
				}
			}
		}
	}
	for _, trusted := range h.trustIPs {
		if ip == trusted {
			return true
		}
	}
	return false
}

// findStaticFile searches the "websdr" directory for a file.
func (h *WebSDRHandler) findStaticFile(name string) string {
	p := filepath.Join("websdr", name)
	if _, err := os.Stat(p); err == nil {
		return p
	}
	return ""
}

// countingResponseWriter wraps http.ResponseWriter to count bytes written.
// It also implements http.Hijacker (required by the WebSocket upgrader) and
// http.Flusher by delegating to the underlying writer when available.
type countingResponseWriter struct {
	http.ResponseWriter
	counter *int64
}

func (c *countingResponseWriter) Write(b []byte) (int, error) {
	n, err := c.ResponseWriter.Write(b)
	if n > 0 {
		atomic.AddInt64(c.counter, int64(n))
	}
	return n, err
}

// Hijack implements http.Hijacker so that the WebSocket upgrader can take
// over the underlying TCP connection.
func (c *countingResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if hj, ok := c.ResponseWriter.(http.Hijacker); ok {
		return hj.Hijack()
	}
	return nil, nil, fmt.Errorf("countingResponseWriter: underlying ResponseWriter does not implement http.Hijacker")
}

// Flush implements http.Flusher.
func (c *countingResponseWriter) Flush() {
	if fl, ok := c.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func (h *WebSDRHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path

	// Wrap the response writer to count HTTP bytes for the stats display.
	cw := &countingResponseWriter{ResponseWriter: w, counter: &h.statHTTPBytes}
	w = cw

	if isWebSocketUpgrade(r) {
		switch {
		case path == "/~~stream" || strings.HasPrefix(path, "/~~stream?"):
			h.handleAudioStream(w, r)
		case strings.HasPrefix(path, "/~~waterstream"):
			h.handleWaterfallStream(w, r)
		default:
			http.Error(w, "unknown websocket path", http.StatusNotFound)
		}
		return
	}

	switch {
	case path == "/" || path == "/index.html":
		h.handleIndexHTML(w, r)
	case path == "/~~orgstatus":
		h.handleOrgStatus(w, r)
	case path == "/~~othersj":
		h.handleOthersJ(w, r)
	case path == "/~~othersjj":
		h.handleOthersJJ(w, r)
	case path == "/~~chat":
		h.handleChat(w, r)
	case path == "/~~fetchdx":
		h.handleFetchDX(w, r)
	case path == "/~~histogram":
		h.handleHistogram(w, r)
	case path == "/~~otherstable":
		h.handleOthersTable(w, r)
	case path == "/~~status":
		h.handleStatus(w, r)
	case path == "/~~logbook":
		h.handleLogbook(w, r)
	case path == "/~~waterfalltext":
		h.handleSysopWaterfallText(w, r)
	case path == "/~~configreload":
		h.handleSysopConfigReload(w, r)
	case path == "/~~setconfig":
		h.handleSysopSetConfig(w, r)
	case path == "/~~setdir":
		h.handleSysopSetDir(w, r)
	case path == "/~~chatcensor":
		h.handleSysopChatCensor(w, r)
	case path == "/~~blockmee":
		h.handleSysopBlockMee(w, r)
	// Dynamic bootstrap JS consumed by websdr-base.js on every page load
	case path == "/tmp/bandinfo.js":
		h.handleBandInfoJS(w, r)
	// Dynamically generated frequency-scale PNG tiles (replaces scaleblack.png placeholder)
	case strings.HasPrefix(path, "/~~scale"):
		h.handleScalePNG(w, r)
	// The vendored waterfall client, with its pan clamp switched on; see websdr_client_patch.go
	case path == "/websdr-waterfall.js":
		h.serveWaterfallJS(w, r)
	// The page-level waterfall rate lives here and overrides the applet's after the
	// first zoom; see websdrBaseJSPatches.
	case path == "/websdr-base.js":
		h.serveBaseJS(w, r)
	// Our Opus client or PA3FWM's original, to match websdr_adpcm_audio.
	case path == "/websdr-sound.js":
		h.serveSoundJS(w, r)
	default:
		h.serveStaticFile(w, r)
	}
}

func isWebSocketUpgrade(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
}

var websdrUpgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true },
}

type websdrConn struct {
	conn        *websocket.Conn
	writeMu     sync.Mutex
	handler     *WebSDRHandler
	clientIP    string
	session     *Session
	sessionID   string
	userEntry   *websdrUserEntry
	statCounter *int64 // points to handler.statAudioBytes or statWFBytes

	tuneKHz   float64
	loKHz     float64
	hiKHz     float64
	mode      int
	squelch   int
	autonotch int
	mute      int
	agcMode   int
	gainDB    float64
	ppm       float64
	ppml      float64
	username  string
	band      int

	// wfBand/wfZoom/wfStart/wfWidth are what the client last asked for, verbatim.
	// wfView is what that resolved to once clamped into the band, and is the window
	// actually being streamed; keeping both is what lets a pan that the clamp swallows
	// be recognised as a no-op instead of retuning radiod for an unchanged view.
	wfBand      int
	wfZoom      int
	wfStart     int
	wfWidth     int
	wfView      websdrView
	wfViewValid bool
	// Waterfall grid geometry, set by applyWaterparamCommand and read by
	// streamWaterfall to resample what radiod delivers onto what the client draws.
	// Equal whenever the exact bandwidth was cheap enough to request; see
	// radiodRoundUpBinBW.
	wfDisplayBinBW float64
	wfServedBinBW  float64
	wfDisplayBins  int
	wfSlow         int
	wfScale        int
	wfFormat       int

	opusEncoder       *OpusEncoderWrapper
	wfState           *WebSDRWaterfallState
	pendingInitFrame1 []byte // init frame 1 queued by applyWaterparamCommand, drained by streamWaterfall
	pendingInitFrame2 []byte // init frame 2 queued by applyWaterparamCommand, drained by streamWaterfall

	lastActivity time.Time

	mu sync.RWMutex
}

func newWebSDRConn(conn *websocket.Conn, handler *WebSDRHandler, clientIP string) *websdrConn {
	return &websdrConn{
		conn:         conn,
		handler:      handler,
		clientIP:     clientIP,
		tuneKHz:      14175.0,
		loKHz:        -3.0,
		hiKHz:        -0.3,
		mode:         0,
		agcMode:      1,
		gainDB:       120,
		wfWidth:      1024,
		wfSlow:       4,
		wfFormat:     9,
		wfState:      NewWebSDRWaterfallState(9),
		lastActivity: time.Now(),
	}
}

// websdrUserSessionID derives the userSessionID for a WebSDR connection.
//
// The page names itself in pid= (see websdrPageIDJS), so its audio and waterfall
// WebSockets share one id however far apart they connect, a waterfall that is
// closed and reopened is still the same listener's, and another tab is another
// listener. This mirrors the KiwiSDR emulation's "kiwi-<timestamp>-<IP>" scheme.
//
// A client that sends no usable pid= is named by the clock instead, which pairs
// its connections only when they arrive in the same second.
func websdrUserSessionID(pageID, clientIP string) string {
	if !websdrPageIDPattern.MatchString(pageID) {
		pageID = strconv.FormatInt(time.Now().Unix(), 10)
	}
	return "websdr-" + pageID + "-" + clientIP
}

var websdrPageIDPattern = regexp.MustCompile(`^[0-9a-z]{8,32}$`)

// websdrPageIDJS gives the page an id and adds it to every WebSocket the page
// opens to this server.
//
// It wraps the constructor, and is served in bandinfo.js, because that is the one
// script both the desktop and the mobile page load first and no browser caches.
// Changing the URLs in the sound and waterfall scripts would go wrong for anyone
// holding an old copy of one of them: one connection would carry the id and the
// other would not, and they would be counted as two listeners every time.
const websdrPageIDJS = `(function(){
var W=window.WebSocket,id="",k;
if(!W)return;
while(id.length<16)id+=Math.random().toString(36).slice(2);
id=id.slice(0,16);
function P(u,p){
u=String(u);
if(u.indexOf("/~~")>=0)u+=(u.indexOf("?")<0?"?":"&")+"pid="+id;
return p===undefined?new W(u):new W(u,p);
}
P.prototype=W.prototype;
for(k in {CONNECTING:0,OPEN:0,CLOSING:0,CLOSED:0})P[k]=W[k];
window.WebSocket=P;
})();
`

// identityForSession returns the identity a User-Agent ban is matched against for
// a WebSDR session: the name the client supplied via "/~~param?name=" (recorded
// by SetUserAgent, and shared between the paired audio and waterfall
// connections), or the websdrClientIdentity placeholder if it has not named
// itself yet.
func (h *WebSDRHandler) identityForSession(userSessionID string) string {
	if name := h.sessions.GetUserAgent(userSessionID); name != "" {
		return name
	}
	return websdrClientIdentity
}

// rejectBannedIdentity reports whether the client's identity matches an active
// User-Agent ban, writing the rejection if so. Unlike the KiwiSDR emulation the
// WebSDR protocol has no password of its own — sessions are created with an
// empty one — so timeout_bypass_ips is the only exemption and the check can be
// made before the WebSocket upgrade.
func (h *WebSDRHandler) rejectBannedIdentity(w http.ResponseWriter, clientIP, userSessionID string) bool {
	ban := clientIdentityBan(h.config, h.ipBanManager, clientIP, "", h.identityForSession(userSessionID))
	if ban == nil {
		return false
	}
	log.Printf("WebSDR: rejected connection from %s: identity matches banned User-Agent pattern %q", clientIP, ban.Pattern)
	http.Error(w, "Unauthorized", http.StatusUnauthorized)
	return true
}

func (c *websdrConn) sendBinary(data []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	err := c.conn.WriteMessage(websocket.BinaryMessage, data)
	if err == nil && c.statCounter != nil {
		atomic.AddInt64(c.statCounter, int64(len(data)))
	}
	return err
}

func (h *WebSDRHandler) handleAudioStream(w http.ResponseWriter, r *http.Request) {
	clientIP := getClientIP(r)
	if h.ipBanManager.IsBanned(clientIP) {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	userSessionID := websdrUserSessionID(r.URL.Query().Get("pid"), clientIP)
	if h.rejectBannedIdentity(w, clientIP, userSessionID) {
		return
	}

	conn, err := websdrUpgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("WebSDR: audio upgrade error: %v", err)
		return
	}

	q := r.URL.Query()

	c := newWebSDRConn(conn, h, clientIP)
	c.statCounter = &h.statAudioBytes

	// Parse mute= and band= from initial URL query
	if v := q.Get("mute"); v != "" {
		c.mute, _ = strconv.Atoi(v)
	}
	if v := q.Get("band"); v != "" {
		c.band, _ = strconv.Atoi(v)
	}

	atomic.AddInt32(&h.audioUserCount, 1)
	defer atomic.AddInt32(&h.audioUserCount, -1)

	c.sessionID = userSessionID
	h.sessions.SetUserAgent(userSessionID, websdrClientIdentity)

	// Register user entry
	entry := &websdrUserEntry{
		sessionID: userSessionID,
		clientIP:  clientIP,
		tuneKHz:   c.tuneKHz,
		band:      c.band,
	}
	c.userEntry = entry
	h.registerUser(entry)
	defer h.unregisterUser(entry)

	freqHz := uint64(c.tuneKHz * 1000)
	session, err := h.sessions.CreateSessionWithBandwidthAndPassword(
		freqHz, "usb", 3000, clientIP, clientIP, userSessionID, "")
	if err != nil {
		log.Printf("WebSDR: failed to create audio session: %v", err)
		conn.Close()
		return
	}
	c.session = session
	h.audioReceiver.GetChannelAudio(session)

	defer func() {
		h.audioReceiver.ReleaseChannelAudio(session)
		_ = h.sessions.DestroySession(session.ID)
		conn.Close()
	}()

	if h.adpcmAudio() {
		done := make(chan struct{})
		go c.readAudioCommands(done)
		c.streamADPCMAudio(done)
		return
	}

	// Initialise Opus encoder using the same config as the main WebSocket handler.
	bitrate := h.config.Audio.Opus.Bitrate
	if bitrate == 0 {
		bitrate = 24000
	}
	complexity := h.config.Audio.Opus.Complexity
	if complexity == 0 {
		complexity = defaultOpusComplexity
	}
	opusEnc, encErr := NewOpusEncoderForClient(session.SampleRate, bitrate, complexity)
	if encErr != nil {
		log.Printf("WebSDR: failed to create Opus encoder: %v", encErr)
		return
	}
	c.opusEncoder = opusEnc

	done := make(chan struct{})
	go c.readAudioCommands(done)
	c.streamOpusAudio(done)
}

func (c *websdrConn) readAudioCommands(done chan struct{}) {
	defer close(done)
	idleTimeout := time.Duration(c.handler.config.Server.SessionTimeout) * time.Second
	for {
		// FEAT-12: set read deadline for idle timeout
		if idleTimeout > 0 {
			_ = c.conn.SetReadDeadline(time.Now().Add(idleTimeout))
		}
		_, msg, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		c.mu.Lock()
		c.lastActivity = time.Now()
		c.mu.Unlock()

		text := strings.TrimSpace(string(msg))
		text = strings.TrimPrefix(text, "GET ")
		if strings.HasPrefix(text, "/~~param") {
			c.applyParamCommand(text)
		} else if strings.HasPrefix(text, "/~~waterparam") {
			c.applyWaterparamCommand(text)
		}
	}
}

func (c *websdrConn) applyParamCommand(text string) {
	idx := strings.Index(text, "?")
	if idx < 0 {
		return
	}
	vals, err := url.ParseQuery(text[idx+1:])
	if err != nil {
		return
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	changed := false

	if v := vals.Get("f"); v != "" {
		newFreq, _ := strconv.ParseFloat(v, 64)
		// Clamp to what the receiver covers, in kHz
		loKHz := float64(c.handler.config.Receiver.MinFreq()) / 1000.0
		hiKHz := float64(c.handler.config.Receiver.MaxFreq()) / 1000.0
		if newFreq < loKHz {
			newFreq = loKHz
		} else if newFreq > hiKHz {
			newFreq = hiKHz
		}
		if newFreq != c.tuneKHz {
			c.tuneKHz = newFreq
			changed = true
		}
	}
	// Parse mode first so the lo/hi Nyquist clamp below uses the correct limit.
	// Only accept known mode integers: 0=SSB/CW, 1=AM, 2=SAM, 4=FM.
	if v := vals.Get("mode"); v != "" {
		m, _ := strconv.Atoi(v)
		switch m {
		case 0, 1, 2, 4:
			c.mode = m
			// unknown values are silently ignored; c.mode retains its previous value
		}
	}
	if v := vals.Get("lo"); v != "" {
		c.loKHz, _ = strconv.ParseFloat(v, 64)
	}
	if v := vals.Get("hi"); v != "" {
		c.hiKHz, _ = strconv.ParseFloat(v, 64)
	}

	// Clamp lo/hi to the Nyquist limit of the audio path.
	// FM, AM, and SAM use 24 kHz sample rate (Nyquist = 12 kHz); SSB/CW use
	// 12 kHz sample rate (Nyquist = 6 kHz).  lo must be ≤ 0, hi must be ≥ 0.
	{
		maxBWKHz := 6.0                                // SSB / CW
		if c.mode == 1 || c.mode == 2 || c.mode == 4 { // AM, SAM, FM
			maxBWKHz = 12.0
		}
		if c.loKHz < -maxBWKHz {
			c.loKHz = -maxBWKHz
		}
		if c.loKHz > 0 {
			c.loKHz = 0
		}
		if c.hiKHz > maxBWKHz {
			c.hiKHz = maxBWKHz
		}
		if c.hiKHz < 0 {
			c.hiKHz = 0
		}
	}
	if v := vals.Get("squelch"); v != "" {
		c.squelch, _ = strconv.Atoi(v)
	}
	if v := vals.Get("mute"); v != "" {
		c.mute, _ = strconv.Atoi(v)
	}
	if v := vals.Get("gain"); v != "" {
		g, _ := strconv.ParseFloat(v, 64)
		if g >= 9999 {
			c.agcMode = 1
		} else {
			c.agcMode = 0
			c.gainDB = g
		}
	}
	if v := vals.Get("name"); v != "" {
		decoded, _ := url.QueryUnescape(v)
		var nb strings.Builder
		count := 0
		for _, r := range decoded {
			if r >= 0x20 && count < 31 {
				nb.WriteRune(r)
				count++
			}
		}
		// HTML-escape so that usernames injected into innerHTML by douu() cannot
		// carry XSS payloads (e.g. <script> tags).
		newName := html.EscapeString(nb.String())
		if newName != c.username {
			// The name the client picks is the identity a User-Agent ban is
			// matched against, so a client renaming itself into a banned pattern
			// mid-session is cut off rather than only caught on its next
			// connect. Closing the socket here is enough: readAudioCommands
			// resets its read deadline every iteration, so expiring the deadline
			// (as the KiwiSDR path does) would not stick, and the deferred
			// cleanup in handleAudioStream closes silently.
			if ban := clientIdentityBan(c.handler.config, c.handler.ipBanManager, c.clientIP, "", newName); ban != nil {
				log.Printf("WebSDR: dropping connection from %s: identity matches banned User-Agent pattern %q",
					c.clientIP, ban.Pattern)
				c.conn.Close()
				return
			}
			c.username = newName
			changed = true
			// Propagate the display name to the shared session manager so that
			// KiwiSDR and native UberSDR user lists can show the WebSDR user's name.
			if c.sessionID != "" {
				c.handler.sessions.SetUserAgent(c.sessionID, newName)
			}
		}
	}
	// FEAT-14: ppm, ppml, autonotch, band
	if v := vals.Get("ppm"); v != "" {
		c.ppm, _ = strconv.ParseFloat(v, 64)
	}
	if v := vals.Get("ppml"); v != "" {
		c.ppml, _ = strconv.ParseFloat(v, 64)
	}
	if v := vals.Get("autonotch"); v != "" {
		c.autonotch, _ = strconv.Atoi(v)
	}
	if v := vals.Get("band"); v != "" {
		newBand, _ := strconv.Atoi(v)
		if newBand != c.band {
			c.band = newBand
			changed = true
		}
	}

	// FEAT-11: bump uu_chseq if position/name/band changed
	if changed && c.userEntry != nil {
		seq := c.handler.chseq.bump()
		c.userEntry.uuChseq = seq
		c.userEntry.tuneKHz = c.tuneKHz
		c.userEntry.username = c.username
		c.userEntry.band = c.band
	}

	if c.session != nil {
		freqHz := uint64(c.tuneKHz * 1000)
		modeStr := websdrModeString(c.mode, c.loKHz, c.hiKHz)
		loHz := int(c.loKHz * 1000)
		hiHz := int(c.hiKHz * 1000)
		_ = c.handler.sessions.UpdateSessionWithEdges(c.session.ID, freqHz, modeStr, loHz, hiHz, true)
	}
}

// websdrMaxPollDivisor bounds how far a client may slow its own polling.
//
// The same ceiling set_rate applies (user_spectrum_websocket.go), and for the
// same reason: the poll is also the channel's keepalive. radiod reloads
// spectrumLifetimeFrames -- 250 blocks, 5 s -- on every command, so at the 100 ms
// poll period a divisor of 8 leaves a 5x margin. Something much larger would let
// the channel reap itself between polls and the waterfall would stall.
const websdrMaxPollDivisor = 8

// applyPollDivisor gives the client the waterfall rate it asked for, by polling
// radiod at that rate rather than by discarding rows afterwards.
//
// `slow` is what the client's speed selector means: send one row in every `slow`.
// It was parsed into c.wfSlow and then read by nothing at all, so every WebSDR
// client has been polling radiod at the full rate whatever it asked for -- and
// each of those polls is a whole spectrum response. Above radiod's crossover
// that response is an FFT over the entire front end (see
// maxWidebandTransformPoints), so the rate is a straight multiplier on the most
// expensive thing a waterfall client can cost.
//
// This applies only when the client has actually asked. A client that never
// sends speed or slow keeps the rate it gets today, so nothing slows down on its
// own; the parsed value is honoured, not imposed.
//
// Shared-channel sessions ignore the divisor by design -- one channel serves
// every default-view client, so no one of them sets the pace. It takes effect if
// a zoom or pan moves the session onto a private channel, which is also where the
// cost is.
func (c *websdrConn) applyPollDivisor(slow int) {
	if c.session == nil {
		return
	}
	if slow < 1 {
		slow = 1
	}
	if slow > websdrMaxPollDivisor {
		slow = websdrMaxPollDivisor
	}
	// The configured base is the rate at "fast"; the selector only ever multiplies
	// it, so a client can slow itself down but never speed itself past what the
	// operator set. websdr_spectrum_divisor.
	c.session.PollDivisor.Store(int32(c.pollDivisorFor(slow)))
}

// pollDivisorFor combines the operator's base rate with the client's Speed setting,
// bounded so the poll still keeps the channel alive.
func (c *websdrConn) pollDivisorFor(slow int) int {
	base := defaultEmulationPollDivisor
	tick := 0
	if c.handler != nil && c.handler.config != nil {
		if d := c.handler.config.Server.WebSDRSpectrumDivisor; d > 0 {
			base = d
		}
		tick = c.handler.config.Spectrum.PollPeriodMs
	}
	return spectrumPollDivisor(base*slow, tick)
}

func (c *websdrConn) applyWaterparamCommand(text string) {
	idx := strings.Index(text, "?")
	if idx < 0 {
		return
	}
	vals, err := url.ParseQuery(text[idx+1:])
	if err != nil {
		return
	}

	c.mu.Lock()

	reset := false
	bandChanged := false
	if v := vals.Get("band"); v != "" {
		n, _ := strconv.Atoi(v)
		if n != c.wfBand {
			c.wfBand = n
			reset = true
			bandChanged = true
		}
	}
	if v := vals.Get("zoom"); v != "" {
		n, _ := strconv.Atoi(v)
		if n != c.wfZoom {
			c.wfZoom = n
			reset = true
		}
	}
	if v := vals.Get("start"); v != "" {
		// The JS sends start as a float (e.g. "122676.085") due to floating-point
		// arithmetic in the zoom calculation.  strconv.Atoi would return 0 for
		// any non-integer string, so we parse as float64 and round to int.
		f, err := strconv.ParseFloat(v, 64)
		if err == nil {
			n := int(math.Round(f))
			// 0x80000001 is the protocol's "leave the offset alone" sentinel. It is a
			// 32-bit value, and a client is as likely to write it signed (-2147483647)
			// as unsigned, so compare it as one — on a 64-bit build the unsigned
			// constant matches neither by itself.
			if int32(n) != int32(-2147483647) && n != c.wfStart {
				c.wfStart = n
				reset = true
			}
		}
	}
	if v := vals.Get("width"); v != "" {
		n, _ := strconv.Atoi(v)
		if n >= 1 && n <= 1024 && n != c.wfWidth {
			c.wfWidth = n
			reset = true
		}
	}
	speedAsked := false
	if v := vals.Get("speed"); v != "" {
		n, _ := strconv.Atoi(v)
		if n > 0 {
			slow := 4 / n
			if slow < 1 {
				slow = 1
			}
			c.wfSlow = slow
			speedAsked = true
		}
	}
	if v := vals.Get("slow"); v != "" {
		n, _ := strconv.Atoi(v)
		if n > 0 {
			c.wfSlow = n
			speedAsked = true
		}
	}
	slow := c.wfSlow
	if v := vals.Get("scale"); v != "" {
		c.wfScale, _ = strconv.Atoi(v)
	}

	if !reset {
		c.mu.Unlock()
		if speedAsked {
			c.applyPollDivisor(slow)
		}
		return
	}

	// The window the client is asking for, clamped into the band.
	//
	// Everything downstream is derived from the clamped triple, so the centre is in
	// band by construction; there is no separate centre clamp any more. There used to
	// be, and it was the second half of the bug: it moved the centre without telling
	// the client, so once `start` went out of band the rows being streamed covered a
	// different piece of spectrum than the axis they were being drawn on, and real
	// signals landed at made-up frequencies instead of the view simply running out.
	// See websdrBand.ClampStart for what puts `start` out of band in the first place.
	view := websdrViewFor(c.handler.config.Receiver, c.wfZoom, c.wfStart, c.wfWidth)

	// A pan or zoom the clamp swallowed whole — dragging further past an edge that is
	// already against the stop — leaves the window exactly where it was. Retuning radiod
	// for that would be a channel reconfigure per mousemove and resetting the encoder
	// would blank the waterfall, both for no change on screen. The client's own offset
	// has still moved; it reconciles that against the last init frame it was sent and
	// shifts each row into place itself.
	if !bandChanged && c.wfViewValid && view.Zoom == c.wfView.Zoom &&
		view.Start == c.wfView.Start && view.Width == c.wfView.Width {
		c.mu.Unlock()
		return
	}
	c.wfView = view
	c.wfViewValid = true

	if c.wfState != nil {
		c.wfState.Reset()
	}

	// Compute spectrum session parameters and pending init frames under the
	// lock, then release the lock before calling UpdateSpectrumSession.
	// UpdateSpectrumSession makes network calls to radiod which can block;
	// holding c.mu during those calls would deadlock streamWaterfall (which
	// needs c.mu to drain SpectrumChan, and radiod blocks waiting for that
	// drain before it can respond to the update).
	//
	// What to ask radiod for is websdrSpectrumParams; see there for the two regimes and
	// why the deep zooms now keep the full display width where they used to be halved to
	// 128 bins stretched across 1024 pixels.
	//
	// The bin count only ever decreases from wfWidth, which starts at 1024 and is the
	// value the channel was created with, so radiod's bin_count-change heap bug (see
	// kiwiSpectrumBins) cannot be triggered.
	//
	// What the client's axis assumes and what we actually ask radiod for differ:
	// streamWaterfall resamples between them. Below the crossover the request is rounded
	// up to a round bandwidth and the extra span is cropped off; above it the bin count
	// is reduced and the row is stretched back to the display width.
	c.wfDisplayBinBW = view.Req.DisplayBinBW
	c.wfServedBinBW = view.Req.BinBandwidth
	c.wfDisplayBins = view.Req.DisplayBins

	sessionID := ""
	if c.session != nil {
		sessionID = c.session.ID
	}

	// Queue init frames for streamWaterfall to send before the next data row.
	//
	// These carry the *clamped* offset, which is what makes the clamp safe: the client
	// keeps the server's zoom and offset as a.g/a.f and, whenever they differ from its
	// own a.b/a.c, shifts each incoming row by the difference and blacks out the part of
	// the screen the band does not reach (function A in websdr-waterfall.js). So a client
	// that insists on a window half off the edge is shown the spectrum that exists, at
	// the right frequencies, with black where there is none.
	frame1, frame2 := WebSDRWaterfallInitFrames(view.Zoom, view.Start, view.Width)
	c.pendingInitFrame1 = frame1
	c.pendingInitFrame2 = frame2

	c.mu.Unlock()

	if speedAsked {
		c.applyPollDivisor(slow)
	}

	// Call UpdateSpectrumSession outside the lock to avoid deadlock with
	// streamWaterfall (which holds c.mu while draining SpectrumChan).
	if sessionID != "" {
		if err := c.handler.sessions.UpdateSpectrumSessionWithCrossover(
			sessionID,
			uint64(view.CentreHz),
			view.Req.BinBandwidth,
			view.Req.BinCount,
			view.Req.Crossover,
		); err != nil {
			log.Printf("WebSDR waterparam: UpdateSpectrumSession error: %v", err)
		}
	}
}

// pollFillFactor is how many rows the client should see for each one radiod
// produces: the operator's divisor, and nothing the client chose.
func (c *websdrConn) pollFillFactor() int {
	if c.handler == nil || c.handler.config == nil {
		return 1
	}
	d := c.handler.config.Server.WebSDRSpectrumDivisor
	if d < 1 {
		return 1
	}
	return d
}

// rowInterval is how often a row should reach the client: the poll tick times the
// client's own Speed setting, with the operator's thinning filled back in.
func (c *websdrConn) rowInterval() time.Duration {
	tick := 100
	if c.handler != nil && c.handler.config != nil && c.handler.config.Spectrum.PollPeriodMs > 0 {
		tick = c.handler.config.Spectrum.PollPeriodMs
	}
	c.mu.RLock()
	slow := c.wfSlow
	c.mu.RUnlock()
	if slow < 1 {
		slow = 1
	}
	return time.Duration(tick*slow) * time.Millisecond
}

func websdrModeString(mode int, loKHz, hiKHz float64) string {
	switch mode {
	case 1:
		return "am"
	case 2:
		return "sam"
	case 4:
		return "fm"
	default:
		if loKHz < 0 && hiKHz <= 0 {
			return "lsb"
		}
		return "usb"
	}
}

// streamOpusAudio streams audio to the client using the UberSDR Opus binary format.
// Wire format (Version 2, identical to the main WebSocket handler):
//
//	[timestamp:8 LE uint64][sampleRate:4 LE uint32][channels:1]
//	[basebandPower:4 LE float32][noiseDensity:4 LE float32][opusData...]
func (c *websdrConn) streamOpusAudio(done <-chan struct{}) {
	// Cache Opus config so we can recreate the encoder if sample rate changes
	// (e.g. when the user switches mode and radiod changes the output sample rate).
	bitrate := c.handler.config.Audio.Opus.Bitrate
	if bitrate == 0 {
		bitrate = 24000
	}
	complexity := c.handler.config.Audio.Opus.Complexity
	if complexity == 0 {
		complexity = defaultOpusComplexity
	}
	encoderSampleRate := c.session.SampleRate

	for {
		select {
		case <-done:
			return
		case <-c.session.Done:
			return
		case pkt, ok := <-c.session.AudioChan:
			if !ok {
				return
			}

			c.mu.RLock()
			isMuted := c.mute != 0
			c.mu.RUnlock()

			// Resolve signal quality from radiod.
			var basebandPower, noiseDensity float32 = -999.0, -999.0
			if rc := c.handler.sessions.radiod; rc != nil {
				if cs := rc.GetChannelStatus(c.session.SSRC); cs != nil {
					basebandPower = cs.BasebandPower
					noiseDensity = cs.NoiseDensity
				}
			}

			sampleRate := pkt.SampleRate
			if sampleRate <= 0 {
				sampleRate = c.handler.config.Audio.DefaultSampleRate
			}

			// Recreate the Opus encoder if the sample rate changed (e.g. mode switch).
			if sampleRate != encoderSampleRate {
				newEnc, err := NewOpusEncoderForClient(sampleRate, bitrate, complexity)
				if err != nil {
					log.Printf("WebSDR: failed to recreate Opus encoder at %d Hz: %v", sampleRate, err)
					continue
				}
				c.opusEncoder = newEnc
				encoderSampleRate = sampleRate
				log.Printf("WebSDR: Opus encoder recreated at %d Hz", sampleRate)
			}

			var pcmData []byte
			if isMuted {
				// Send silence: 20 ms of zero PCM (big-endian int16, matching radiod format).
				silenceSamples := sampleRate / 50
				pcmData = make([]byte, silenceSamples*2)
			} else {
				pcmData = pkt.PCMData
			}

			opusData, err := c.opusEncoder.EncodeBinary(pcmData)
			if err != nil {
				log.Printf("WebSDR: Opus encode error: %v", err)
				continue
			}

			// Build Version 2 packet (21-byte header + Opus payload).
			packet := make([]byte, 21+len(opusData))
			binary.LittleEndian.PutUint64(packet[0:8], uint64(pkt.GPSTimeNs))
			binary.LittleEndian.PutUint32(packet[8:12], uint32(sampleRate))
			packet[12] = 1 // mono
			binary.LittleEndian.PutUint32(packet[13:17], math.Float32bits(basebandPower))
			binary.LittleEndian.PutUint32(packet[17:21], math.Float32bits(noiseDensity))
			copy(packet[21:], opusData)

			if err := c.sendBinary(packet); err != nil {
				return
			}
			// Track audio bytes sent in session (feeds admin panel throughput display)
			c.session.AddAudioBytes(uint64(len(packet)))
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Waterfall stream handler (§4)
// ─────────────────────────────────────────────────────────────────────────────

// handleWaterfallStream handles /~~waterstream[N] WebSocket connections.
// MINOR-16: band index extracted from path suffix.
func (h *WebSDRHandler) handleWaterfallStream(w http.ResponseWriter, r *http.Request) {
	clientIP := getClientIP(r)
	if h.ipBanManager.IsBanned(clientIP) {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	userSessionID := websdrUserSessionID(r.URL.Query().Get("pid"), clientIP)
	if h.rejectBannedIdentity(w, clientIP, userSessionID) {
		return
	}

	// MINOR-16: extract band index from path suffix (/~~waterstream0, /~~waterstream1, …)
	path := r.URL.Path
	bandIdx := 0
	for _, prefix := range []string{"/~~waterstream", "/~~wf"} {
		if strings.HasPrefix(path, prefix) {
			suffix := strings.TrimPrefix(path, prefix)
			if n, err := strconv.Atoi(suffix); err == nil {
				bandIdx = n
			}
			break
		}
	}

	conn, err := websdrUpgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("WebSDR: waterfall upgrade error: %v", err)
		return
	}

	c := newWebSDRConn(conn, h, clientIP)
	c.statCounter = &h.statWFBytes
	c.wfBand = bandIdx
	c.wfFormat = 9

	// The opening view comes from the handshake query, not from a fixed zoom 0.
	//
	// On the very first connect the client does not send a /~~waterparam at all — it
	// puts width, zoom and start in the WebSocket URL and only starts sending waterparam
	// on later reconnects (b.u in websdr-waterfall.js). Ignoring them meant a page that
	// opened already zoomed, or a phone whose waterfall is narrower than 1024, was shown
	// the full band on an axis drawn for something else until the next pan.
	q := r.URL.Query()
	reqZoom, _ := strconv.Atoi(q.Get("zoom"))
	reqStart := 0
	if f, err := strconv.ParseFloat(q.Get("start"), 64); err == nil {
		reqStart = int(math.Round(f))
	}
	reqWidth := 1024
	if n, err := strconv.Atoi(q.Get("width")); err == nil {
		reqWidth = n
	}

	view := websdrViewFor(h.config.Receiver, reqZoom, reqStart, reqWidth)
	c.wfZoom, c.wfStart, c.wfWidth = reqZoom, reqStart, view.Width
	c.wfView = view
	c.wfViewValid = true

	// Send init frames (§4.2) as two separate WebSocket binary messages.
	// Frame 1 (0xFF 0x01 ...): sets zoom and scroll offset (a.g, a.f).
	// Frame 2 (0xFF 0x02 ...): sets pixel width (a.m).
	{
		frame1, frame2 := WebSDRWaterfallInitFrames(view.Zoom, view.Start, view.Width)
		if err := c.sendBinary(frame1); err != nil {
			conn.Close()
			return
		}
		if err := c.sendBinary(frame2); err != nil {
			conn.Close()
			return
		}
	}

	session, err := h.sessions.CreateSpectrumSessionWithUserID(clientIP, clientIP, userSessionID)
	if err != nil {
		log.Printf("WebSDR: failed to create waterfall session: %v", err)
		conn.Close()
		return
	}
	c.session = session
	c.sessionID = userSessionID

	// Start at the operator's rate. A client that never touches its Speed selector
	// would otherwise poll at the full tick, which is the case this exists for.
	c.applyPollDivisor(c.wfSlow)

	// BUG-D: tune the spectrum session immediately to the view from the handshake so
	// the waterfall shows data before the first /~~waterparam command arrives — which
	// on a first connect never comes.
	{
		// Recorded so the rows that arrive before the client's first waterparam
		// command are put on the same grid as every row after it.
		c.mu.Lock()
		c.wfDisplayBinBW = view.Req.DisplayBinBW
		c.wfServedBinBW = view.Req.BinBandwidth
		c.wfDisplayBins = view.Req.DisplayBins
		c.mu.Unlock()
		_ = h.sessions.UpdateSpectrumSessionWithCrossover(session.ID, uint64(view.CentreHz), view.Req.BinBandwidth, view.Req.BinCount, view.Req.Crossover)
	}

	defer func() {
		_ = h.sessions.DestroySession(session.ID)
		conn.Close()
	}()

	done := make(chan struct{})
	go c.readWaterfallCommands(done)
	c.streamWaterfall(done)
}

// readWaterfallCommands reads /~~waterparam text commands from the waterfall WebSocket.
func (c *websdrConn) readWaterfallCommands(done chan struct{}) {
	defer close(done)
	for {
		_, msg, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		text := strings.TrimSpace(string(msg))
		text = strings.TrimPrefix(text, "GET ")
		if strings.HasPrefix(text, "/~~waterparam") {
			c.applyWaterparamCommand(text)
		}
	}
}

// streamWaterfall streams waterfall rows to the client.
//
// Rows leave at the rate the client asked for, which is not the rate radiod is
// polled at. websdr_spectrum_divisor thins the polling so radiod is not asked to
// produce a whole spectrum response for every row -- see applyPollDivisor -- and the
// gap that leaves is filled by repeating the last row.
//
// That is a real trade, not a free one: the repeat carries nothing new, so each
// measurement occupies two rows of waterfall and half as much history fits on screen.
// What it buys is the scroll rate. A real WebSDR runs its waterfall at the full rate,
// and a visibly slower one reads as a broken receiver rather than a cheaper one. It
// costs little on the wire -- format 9 codes an unchanged row as one bit per pixel,
// 128 bytes against about 164 for a real one.
//
// Only the operator's share of the divisor is filled. The client's own Speed setting
// multiplies on top and is left alone: someone who picked "slow" asked for a slow
// waterfall and gets one.
func (c *websdrConn) streamWaterfall(done <-chan struct{}) {
	var lastRow []byte
	var fill waterfallFill
	repeat := time.NewTicker(c.rowInterval())
	defer repeat.Stop()

	for {
		select {
		case <-done:
			return
		case <-c.session.Done:
			return
		case <-repeat.C:
			fill.SetFactor(c.pollFillFactor())
			if !fill.Take() {
				continue
			}
			encoded := c.wfState.EncodeRow(lastRow)
			if err := c.sendBinary(encoded); err != nil {
				return
			}
			c.session.AddWaterfallBytes(uint64(len(encoded)))
		case pkt, ok := <-c.session.SpectrumChan:
			if !ok {
				return
			}

			c.mu.Lock()
			wfWidth := c.wfWidth
			pf1 := c.pendingInitFrame1
			pf2 := c.pendingInitFrame2
			c.pendingInitFrame1 = nil
			c.pendingInitFrame2 = nil
			// Read with wfWidth, not separately: a zoom arriving between the two
			// would pair one row's width with the next row's grid.
			srcBinBW, dstBinBW, dstBins := c.wfServedBinBW, c.wfDisplayBinBW, c.wfDisplayBins
			c.mu.Unlock()

			// Flush any pending init frames (queued by applyWaterparamCommand
			// on zoom/pan/width change) before sending the next data row.
			// Sent as two separate WebSocket binary messages.
			if len(pf1) > 0 {
				if err := c.sendBinary(pf1); err != nil {
					return
				}
				if err := c.sendBinary(pf2); err != nil {
					return
				}
			}

			if wfWidth < 1 {
				wfWidth = 1024
			}

			// BUG-I: Unwrap FFT data from radiod's DC-centred layout to
			// low-frequency-first order expected by the WebSDR waterfall.
			// Radiod sends: [DC … +Nyquist, -Nyquist … -DC]
			// We need:      [-Nyquist … DC … +Nyquist]  (low → high)
			n := len(pkt)
			unwrapped := make([]float32, n)
			if n > 0 {
				half := n / 2
				copy(unwrapped[0:half], pkt[half:n])
				copy(unwrapped[half:n], pkt[0:half])
			}

			// Crop and rescale onto the grid the client's axis assumes. A no-op
			// whenever the exact bandwidth was cheap enough to request outright,
			// which is every zoom above radiod's crossover; below it radiod is
			// serving a round bandwidth slightly wider than the view, and this is
			// what puts the signals back at the right frequencies.
			if dstBins > 0 && srcBinBW > 0 && dstBinBW > 0 && srcBinBW != dstBinBW {
				unwrapped = resampleSpectrumOntoGrid(unwrapped, srcBinBW, dstBinBW, dstBins)
			}

			// BUG-H: The browser's `slow` parameter is an animation-frame
			// skip count on the client side — it does NOT mean the server
			// should drop packets.  Send every spectrum packet we receive.
			pixels := spectrumToPixels(unwrapped, wfWidth, c.handler)

			// MINOR-24: apply waterfall text overlay before encoding
			c.handler.wfTextMu.Lock()
			textRows := c.handler.wfTextRows
			c.handler.wfTextMu.Unlock()
			if len(textRows) > 0 {
				applyWaterfallTextOverlay(pixels, textRows, wfWidth)
			}

			// Encode row using WebSDR waterfall format
			encoded := c.wfState.EncodeRow(pixels)
			if err := c.sendBinary(encoded); err != nil {
				return
			}
			// Track waterfall bytes sent in session (feeds admin panel throughput display)
			c.session.AddWaterfallBytes(uint64(len(encoded)))

			// Kept for the repeat ticker, and the ticker restarted so a fill only
			// ever lands in a gap rather than straight after a real row.
			lastRow = append(lastRow[:0], pixels...)
			fill.Real()
			repeat.Reset(c.rowInterval())
		}
	}
}

// spectrumToPixels converts FFT power data (dBFS float32) to waterfall pixel values.
//
// The SpectrumChan carries dBFS values (e.g. -120.0 … 0.0).  The WebSDR
// waterfall pixel range is 0–255 where 0 = noise floor and 255 = full scale.
// We map linearly:
//
//	pixel = clamp((dBFS - floorDBFS) * 255 / rangeDB, 0, 255)
//
// floorDBFS defaults to -120 dBFS and rangeDB to 100 dB, giving:
//
//	-120 dBFS → 0   (noise floor)
//	 -20 dBFS → 255 (strong signal)
//
// WebSDRWaterfallCalibration shifts the floor up/down (positive = brighter).
func spectrumToPixels(fftData []float32, width int, h *WebSDRHandler) []byte {
	pixels := make([]byte, width)
	n := len(fftData)
	if n == 0 {
		return pixels
	}

	// Calibration offset in dB (positive = brighter / lower noise floor).
	calibration := float32(0)
	if h != nil && h.config != nil {
		calibration = h.config.Server.WebSDRWaterfallCalibration
	}

	const floorDBFS = float32(-120.0)
	const rangeDB = float32(100.0)

	for i := 0; i < width; i++ {
		// Map pixel column to FFT bin (nearest-neighbour).
		srcIdx := i * n / width
		if srcIdx >= n {
			srcIdx = n - 1
		}
		dbfs := fftData[srcIdx] + calibration

		// Linear dBFS → pixel mapping.
		idx := int((dbfs - floorDBFS) * 255.0 / rangeDB)
		if idx < 0 {
			idx = 0
		}
		if idx > 255 {
			idx = 255
		}
		pixels[i] = byte(idx)
	}

	return pixels
}

// applyWaterfallTextOverlay overlays text rows onto waterfall pixels (MINOR-24).
// textRows is a slice of raw pixel rows (each row is wfWidth bytes).
func applyWaterfallTextOverlay(pixels []byte, textRows [][]byte, wfWidth int) {
	if len(textRows) == 0 || len(pixels) == 0 {
		return
	}
	// Use the first text row as an overlay mask
	row := textRows[0]
	limit := len(row)
	if limit > wfWidth {
		limit = wfWidth
	}
	if limit > len(pixels) {
		limit = len(pixels)
	}
	for i := 0; i < limit; i++ {
		if row[i] != 0 {
			pixels[i] = row[i]
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP helper utilities
// ─────────────────────────────────────────────────────────────────────────────

// websdrServerVersion is the Server: header value sent on every WebSDR HTTP
// response.  The format matches the real WebSDR software (YYYYMMDD.HHMM-64)
// so that the websdr.org directory server recognises us as a WebSDR instance
// when it makes its /~~orgstatus callback.
const websdrServerVersion = "WebSDR/20140718.1506-64"

// websdrFirstRequestTimeout bounds how long a newly accepted WebSDR
// connection may stay silent before we give up on it.  Sized for the
// websdr.org directory callback, which idles ~60 s before its first
// /~~orgstatus request (measured; PhantomSDR+ keeps the socket open for the
// same reason).  180 s leaves headroom without holding sockets indefinitely.
const websdrFirstRequestTimeout = 180 * time.Second

// serverHeaderWriter wraps an http.ResponseWriter to inject the WebSDR
// Server: header before the first Write or WriteHeader call.
type serverHeaderWriter struct {
	http.ResponseWriter
	written bool
}

func (s *serverHeaderWriter) ensureHeader() {
	if !s.written {
		s.written = true
		s.ResponseWriter.Header().Set("Server", websdrServerVersion)
	}
}

func (s *serverHeaderWriter) WriteHeader(code int) {
	s.ensureHeader()
	s.ResponseWriter.WriteHeader(code)
}

func (s *serverHeaderWriter) Write(b []byte) (int, error) {
	s.ensureHeader()
	return s.ResponseWriter.Write(b)
}

// Hijack implements http.Hijacker so that WebSocket upgrades work through
// this middleware wrapper.
func (s *serverHeaderWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if hj, ok := s.ResponseWriter.(http.Hijacker); ok {
		return hj.Hijack()
	}
	return nil, nil, fmt.Errorf("serverHeaderWriter: underlying ResponseWriter does not implement http.Hijacker")
}

// WebSDRServerHeaderMiddleware injects "Server: WebSDR/..." on every response
// served by the WebSDR HTTP server.
func WebSDRServerHeaderMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(&serverHeaderWriter{ResponseWriter: w}, r)
	})
}

// ─────────────────────────────────────────────────────────────────────────────
// WebSDR TCP router
//
// websdr.org sends HTTP/1.1 requests WITHOUT a Host: header, which Go's
// http.Server rejects with "400 Bad Request" before the request ever reaches
// our handler.  To work around this, we run a raw TCP accept loop that peeks
// at each connection's first request line:
//
//   • /~~orgstatus  → handled directly with raw socket I/O (the websdr.org
//                     keep-alive protocol requires raw text responses for
//                     follow-up requests — no HTTP framing)
//   • everything else → forwarded to Go's http.Server via a channelListener
//                       (a virtual net.Listener backed by a Go channel)
//
// This is the Go equivalent of the Python proxy's handle_client() function.
// ─────────────────────────────────────────────────────────────────────────────

// channelListener is a net.Listener backed by a Go channel.  Connections are
// fed into it via the Enqueue method and consumed by http.Server.Serve().
type channelListener struct {
	ch     chan net.Conn
	addr   net.Addr
	closed chan struct{}
}

func newChannelListener(addr net.Addr) *channelListener {
	return &channelListener{
		ch:     make(chan net.Conn, 64),
		addr:   addr,
		closed: make(chan struct{}),
	}
}

func (cl *channelListener) Accept() (net.Conn, error) {
	select {
	case conn, ok := <-cl.ch:
		if !ok {
			return nil, fmt.Errorf("listener closed")
		}
		return conn, nil
	case <-cl.closed:
		return nil, fmt.Errorf("listener closed")
	}
}

func (cl *channelListener) Close() error {
	select {
	case <-cl.closed:
	default:
		close(cl.closed)
	}
	return nil
}

func (cl *channelListener) Addr() net.Addr { return cl.addr }

// Enqueue sends a connection to the http.Server for processing.
func (cl *channelListener) Enqueue(conn net.Conn) {
	select {
	case cl.ch <- conn:
	case <-cl.closed:
		conn.Close()
	}
}

// prefixConn wraps a net.Conn with some already-read bytes prepended.
// The first Read calls drain the prefix buffer; subsequent reads go to
// the underlying connection.
type prefixConn struct {
	net.Conn
	reader io.Reader
}

func newPrefixConn(conn net.Conn, prefix []byte) net.Conn {
	return &prefixConn{
		Conn:   conn,
		reader: io.MultiReader(bytes.NewReader(prefix), conn),
	}
}

func (pc *prefixConn) Read(b []byte) (int, error) {
	return pc.reader.Read(b)
}

// websdrTCPRouter accepts raw TCP connections and routes them:
//   - /~~orgstatus requests are handled directly (raw socket I/O)
//   - everything else is forwarded to the http.Server via channelListener
func websdrTCPRouter(ln net.Listener, cl *channelListener, handler *WebSDRHandler) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			select {
			case <-cl.closed:
				return // shutting down
			default:
			}
			log.Printf("WebSDR: TCP accept error: %v", err)
			continue
		}
		go websdrRouteConn(conn, cl, handler)
	}
}

// websdrRouteConn reads the first HTTP request from a connection and routes it.
func websdrRouteConn(conn net.Conn, cl *channelListener, handler *WebSDRHandler) {
	remoteAddr := conn.RemoteAddr().String()

	// Read until we see \r\n\r\n (end of HTTP headers).
	// Set a deadline so we don't block forever on silent connections.
	//
	// This must be generous: after registration, the websdr.org directory
	// opens the /~~orgstatus callback connection and then sits IDLE for
	// roughly 60 s before sending its first request.  A short deadline here
	// closes that socket before the directory ever speaks, and the receiver
	// silently never appears in the listing.  Normal clients (browsers,
	// curl) send immediately, so the long deadline only ever applies to
	// genuinely silent connections.
	conn.SetReadDeadline(time.Now().Add(websdrFirstRequestTimeout))
	var buf []byte
	tmp := make([]byte, 4096)
	for {
		n, err := conn.Read(tmp)
		if n > 0 {
			buf = append(buf, tmp[:n]...)
		}
		if bytes.Contains(buf, []byte("\r\n\r\n")) {
			break
		}
		if err != nil || len(buf) > 65536 {
			// A connection that sends nothing and hangs up is a port scanner or a
			// bare TCP health check, not a fault -- on a public port that is most
			// of the traffic, so it is not logged. Two cases still are: a client
			// that sent something but never a complete request, and a deadline
			// expiry, which is how a too-short websdrFirstRequestTimeout shows up
			// when the websdr.org directory idles before speaking.
			timedOut := false
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				timedOut = true
			}
			if len(buf) > 0 || timedOut {
				log.Printf("WebSDR: TCP route read failed for %s: read %d bytes, err=%v",
					remoteAddr, len(buf), err)
			}
			conn.Close()
			return
		}
	}
	conn.SetReadDeadline(time.Time{}) // clear deadline

	// Extract the first request line.
	firstLine := ""
	if idx := bytes.Index(buf, []byte("\r\n")); idx >= 0 {
		firstLine = string(buf[:idx])
	} else {
		firstLine = string(buf)
	}

	// Route based on the request path.
	if strings.Contains(firstLine, "/~~orgstatus") {
		// Handle directly with raw socket I/O.
		websdrHandleOrgStatusRaw(conn, buf, handler)
	} else {
		// Forward to Go's http.Server.  If the request lacks a Host:
		// header (websdr.org omits it), inject one so Go's HTTP parser
		// doesn't reject it with 400.
		if !hasHostHeader(buf) && bytes.Contains(buf, []byte("HTTP/1.1")) {
			log.Printf("WebSDR: injecting Host header for %s (missing from request)", remoteAddr)
			buf = injectHostHeader(buf)
		}
		cl.Enqueue(newPrefixConn(conn, buf))
	}
}

// hasHostHeader checks if the raw HTTP request bytes contain a Host: header.
func hasHostHeader(raw []byte) bool {
	idx := bytes.Index(raw, []byte("\r\n\r\n"))
	if idx < 0 {
		idx = len(raw)
	}
	headers := raw[:idx]
	// Skip the request line.
	if lineEnd := bytes.Index(headers, []byte("\r\n")); lineEnd >= 0 {
		headers = headers[lineEnd+2:]
	}
	for len(headers) > 0 {
		lineEnd := bytes.Index(headers, []byte("\r\n"))
		var line []byte
		if lineEnd >= 0 {
			line = headers[:lineEnd]
			headers = headers[lineEnd+2:]
		} else {
			line = headers
			headers = nil
		}
		if len(line) >= 5 && bytes.EqualFold(line[:5], []byte("host:")) {
			return true
		}
	}
	return false
}

// injectHostHeader inserts "Host: localhost\r\n" after the request line.
func injectHostHeader(raw []byte) []byte {
	idx := bytes.Index(raw, []byte("\r\n"))
	if idx < 0 {
		return raw
	}
	var out bytes.Buffer
	out.Write(raw[:idx])
	out.WriteString("\r\nHost: localhost")
	out.Write(raw[idx:])
	return out.Bytes()
}

// websdrHandleOrgStatusRaw handles /~~orgstatus requests using raw socket I/O,
// exactly like the Python proxy script.  Supports the websdr.org keep-alive
// protocol: first request gets a proper HTTP response, subsequent requests on
// the same connection get just the raw body text (no HTTP headers).
func websdrHandleOrgStatusRaw(conn net.Conn, firstReqRaw []byte, handler *WebSDRHandler) {
	defer conn.Close()

	remoteAddr := conn.RemoteAddr().String()
	if host, _, err := net.SplitHostPort(remoteAddr); err == nil {
		remoteAddr = host
	}

	// Parse config= from the first request.
	reqCfg := ""
	if m := orgStatusConfigRe.FindSubmatch(firstReqRaw); m != nil {
		reqCfg = string(m[1])
	}

	// Build the response.
	fullBody := handler.buildOrgStatusBody()
	cookieVal := "ID=" + websdrOrgStatusID(handler.config) + "; expires=Thu, 31-Dec-2099 00:00:00 GMT"
	users := handler.sessions.GetNonBypassedUserCount()
	usersLine := fmt.Sprintf("Users: %d\n", users)

	cacheHit := reqCfg != "" && reqCfg == strconv.Itoa(orgStatusSerial)
	var respBody string
	if cacheHit {
		respBody = usersLine
	} else {
		respBody = fullBody
	}

	// ── First response: proper HTTP with headers ────────────────────────
	respBodyBytes := []byte(respBody)
	var hdr bytes.Buffer
	fmt.Fprintf(&hdr, "HTTP/1.1 200 OK\r\n")
	fmt.Fprintf(&hdr, "Server: %s\r\n", websdrServerVersion)
	fmt.Fprintf(&hdr, "Content-Length: %d\r\n", len(respBodyBytes))
	fmt.Fprintf(&hdr, "Content-Type: text/plain\r\n")
	fmt.Fprintf(&hdr, "Cache-control: no-cache\r\n")
	fmt.Fprintf(&hdr, "Set-Cookie: %s\r\n", cookieVal)
	fmt.Fprintf(&hdr, "\r\n")

	conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if _, err := conn.Write(hdr.Bytes()); err != nil {
		log.Printf("WebSDR: /~~orgstatus raw write error: %v", err)
		return
	}
	if _, err := conn.Write(respBodyBytes); err != nil {
		log.Printf("WebSDR: /~~orgstatus raw write error: %v", err)
		return
	}

	if cacheHit {
		log.Printf("WebSDR: /~~orgstatus from %s (HTTP, cache hit, %d bytes)", remoteAddr, len(respBodyBytes))
	} else {
		log.Printf("WebSDR: /~~orgstatus from %s (HTTP, full, %d bytes)", remoteAddr, len(respBodyBytes))
	}

	// ── Subsequent requests: raw body text, no HTTP framing ─────────────
	// websdr.org sends follow-up GET requests on the same TCP connection.
	// We respond with just the body text — no HTTP status line, no headers.
	// This matches the real WebSDR binary's behavior (confirmed via pcap).
	//
	// leftover holds any bytes read past the \r\n\r\n of the previous
	// request (pipelining).
	idx := bytes.Index(firstReqRaw, []byte("\r\n\r\n"))
	var leftover []byte
	if idx >= 0 && idx+4 < len(firstReqRaw) {
		leftover = firstReqRaw[idx+4:]
	}

	for {
		conn.SetReadDeadline(time.Now().Add(120 * time.Second))

		data := leftover
		leftover = nil
		for {
			if bytes.Contains(data, []byte("\r\n\r\n")) {
				break
			}
			tmp := make([]byte, 4096)
			n, err := conn.Read(tmp)
			if n > 0 {
				data = append(data, tmp[:n]...)
			}
			if err != nil {
				// EOF or timeout — connection closed.
				return
			}
		}

		// Split at the first \r\n\r\n.
		parts := bytes.SplitN(data, []byte("\r\n\r\n"), 2)
		reqRaw := string(parts[0])
		if len(parts) > 1 {
			leftover = parts[1]
		}

		// Parse config= parameter.
		reqCfg = ""
		if m := orgStatusConfigRe.FindStringSubmatch(reqRaw); m != nil {
			reqCfg = m[1]
		}

		// Build the response body.
		users = handler.sessions.GetNonBypassedUserCount()
		usersLine = fmt.Sprintf("Users: %d\n", users)

		isCacheHit := reqCfg != "" && reqCfg == strconv.Itoa(orgStatusSerial)
		var rawResp string
		if isCacheHit {
			// Heartbeat: user count only, several times a minute. Not logged.
			rawResp = usersLine
		} else {
			rawResp = handler.buildOrgStatusBody()
			log.Printf("WebSDR: /~~orgstatus keep-alive from %s (raw, full, %d bytes)", remoteAddr, len(rawResp))
		}

		// Write raw body text — NO HTTP status line, NO headers.
		conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if _, err := conn.Write([]byte(rawResp)); err != nil {
			log.Printf("WebSDR: /~~orgstatus keep-alive write error: %v", err)
			return
		}
	}
}

func noCacheHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Expires", "0")
}

func jsEscape(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "\n", `\n`)
	s = strings.ReplaceAll(s, "\r", `\r`)
	return s
}

// sanitizeChatField strips control characters and truncates to maxLen runes.
func sanitizeChatField(s string, maxLen int) string {
	var b strings.Builder
	count := 0
	for _, r := range s {
		if r >= 0x20 && count < maxLen {
			b.WriteRune(r)
			count++
		}
	}
	return b.String()
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~orgstatus (§6.5)
//
// websdr.org connects back to this endpoint to verify the SDR is live and to
// retrieve its configuration.  The response MUST be plain text in the format
// used by the reference WebSDR implementation (LF line endings, not CRLF):
//
//   Config: <serial>\n
//   <org_info block verbatim, with email XOR-obfuscated>\n
//   Mobile: m.html\n
//   Bands: 1\n
//   Band: 0 <centreKHz> <widthKHz> HF\n
//   Users: <n>\n
//
// If the request includes ?config=<serial> matching the current serial, only
// "Users: <n>\n" is returned (cache optimisation).
// ─────────────────────────────────────────────────────────────────────────────

// orgStatusSerial is a process-lifetime serial number for the /~~orgstatus
// Config: field.  Initialised once from the Unix timestamp at startup.
var orgStatusSerial = int(time.Now().Unix() & 0x7fffffff)

// orgStatusConfigRe extracts the config= parameter from a raw HTTP request.
var orgStatusConfigRe = regexp.MustCompile(`[?&]config=(-?\d+)`)

func (h *WebSDRHandler) handleOrgStatus(w http.ResponseWriter, r *http.Request) {
	// Fallback only.  In practice websdrTCPRouter intercepts every request
	// whose first line contains "/~~orgstatus" and answers it with raw socket
	// I/O (websdrHandleOrgStatusRaw), because the websdr.org directory reuses
	// the connection and expects unframed body text on follow-up polls —
	// something http.Server cannot produce.  This handler is reachable only
	// via a request that hides the path from that literal check (e.g. percent
	// encoding), so it just answers the first request correctly and stops.
	respBody := h.buildOrgStatusBody()
	if reqCfg := r.URL.Query().Get("config"); reqCfg == strconv.Itoa(orgStatusSerial) {
		respBody = fmt.Sprintf("Users: %d\n", h.sessions.GetNonBypassedUserCount())
	}

	w.Header().Set("Content-Type", "text/plain")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Length", strconv.Itoa(len(respBody)))
	w.Header().Set("Set-Cookie", "ID="+websdrOrgStatusID(h.config)+
		"; expires=Thu, 31-Dec-2099 00:00:00 GMT")
	w.Header()["Date"] = nil
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(respBody))
}

// buildOrgStatusBody constructs the full /~~orgstatus response body text.
func (h *WebSDRHandler) buildOrgStatusBody() string {
	users := h.sessions.GetNonBypassedUserCount()
	var buf bytes.Buffer

	fmt.Fprintf(&buf, "Config: %d\n", orgStatusSerial)

	// Qth: Maidenhead grid locator derived from GPS coordinates
	qth := latLonToGridSquare(h.config.Admin.GPS.Lat, h.config.Admin.GPS.Lon)
	fmt.Fprintln(&buf, "Qth: "+qth)

	// Description: "0-<top> MHz SDR[, <Callsign>][, <Location>]" — the text websdr.org
	// shows in its listing, so it states the receiver's real coverage.
	descParts := []string{fmt.Sprintf("0-%.0f MHz SDR", float64(h.config.Receiver.Span())/1e6)}
	if h.config.Admin.Callsign != "" {
		descParts = append(descParts, h.config.Admin.Callsign)
	}
	if h.config.Admin.Location != "" {
		descParts = append(descParts, h.config.Admin.Location)
	}
	fmt.Fprintln(&buf, "Description: "+strings.Join(descParts, ", "))

	fmt.Fprintf(&buf, "Logo: logo.png\n")

	// Email: websdr_email if set, otherwise fall back to admin.email
	{
		email := h.config.Server.WebSDREmail
		if email == "" {
			email = h.config.Admin.Email
		}
		if email != "" {
			// XOR-obfuscate the email address value (bytes > 0x1f XOR'd with 0x01).
			addr := []byte(email)
			for j := range addr {
				if addr[j] > 31 {
					addr[j] ^= 0x01
				}
			}
			fmt.Fprintln(&buf, "Email: "+string(addr))
		}
	}

	// Mobile page: emit only if a mobile HTML file exists in the static dirs.
	mobileCandidates := []string{"m.html", "mobile.html", "mobile/index.html"}
	for _, candidate := range mobileCandidates {
		if h.findStaticFile(candidate) != "" {
			fmt.Fprintf(&buf, "Mobile: %s\n", candidate)
			break
		}
	}

	antenna := h.config.Admin.Antenna
	if antenna == "" {
		antenna = "HF"
	}
	// Band: <index> <centreKHz> <widthKHz> <name> — the coverage websdr.org lists us
	// under, so it follows the receiver rather than claiming a fixed 10 kHz-30 MHz.
	geom := websdrBandFor(h.config.Receiver)
	fmt.Fprintf(&buf, "Bands: 1\n")
	fmt.Fprintf(&buf, "Band: 0 %f %f %s\n", geom.CentreHz()/1000.0, geom.WidthHz()/1000.0, antenna)

	fmt.Fprintf(&buf, "Users: %d\n", users)

	return buf.String()
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~othersj (§6.2) — legacy user list + stats
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleOthersJ(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)
	w.Header().Set("Content-Type", "application/javascript")

	clientChseq, _ := strconv.Atoi(r.URL.Query().Get("chseq"))
	_ = clientChseq
	currentChseq := h.chseq.get()
	users := h.sessions.GetNonBypassedAudioUsers()
	audioUsers := h.sessions.GetNonBypassedUserCount()
	// Reset the uu_* arrays so stale users are cleared, then emit uu() calls.
	fmt.Fprintf(w, "uu_chseq=%d;\n", currentChseq)
	fmt.Fprintf(w, "uu_names=[];\n")
	fmt.Fprintf(w, "uu_bands=[];\n")
	fmt.Fprintf(w, "uu_freqs=[];\n")
	for i, u := range users {
		normFreq := websdrNormalizeFreq(float64(u.FrequencyHz)/1000.0, websdrBandFor(h.config.Receiver))
		fmt.Fprintf(w, "uu(%d,%q,%d,%.6f);\n",
			i,
			u.DisplayName,
			0, // band not tracked in unified view; use 0 (all-band)
			normFreq,
		)
	}
	// Populate the stats div with WebSDR-specific information.
	// /~~othersj is the legacy endpoint; throughput stats are not reset here
	// (only /~~othersjj resets them, since that's what the JS polls every 1 s).
	audioKBps, wfKBps, httpKBps := h.websdrThroughputStats()
	statsHTML := fmt.Sprintf("Past ~1s: %d users; audio %.1f kb/s, waterfall %.1f kb/s, http %.1f kb/s",
		audioUsers, audioKBps, wfKBps, httpKBps)
	fmt.Fprintf(w, "if(statsobj)statsobj.innerHTML=%q;\n", statsHTML)
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~othersjj (§6.3) — compact user list (polled by ajaxFunction3 every 1 s)
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleOthersJJ(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)
	w.Header().Set("Content-Type", "application/javascript")

	users := h.sessions.GetNonBypassedAudioUsers()
	currentChseq := h.chseq.get()
	audioUsers := h.sessions.GetNonBypassedUserCount()
	// Reset the uu_* arrays so stale users are cleared, then emit uu() calls.
	// douu() reads uu_names[], uu_bands[], uu_freqs[] which are populated by uu().
	// freq must be a normalized 0–1 fraction of the band width so that douu()
	// can compute the correct pixel offset on the 1024px-wide band display.
	fmt.Fprintf(w, "uu_chseq=%d;\n", currentChseq)
	fmt.Fprintf(w, "uu_names=[];\n")
	fmt.Fprintf(w, "uu_bands=[];\n")
	fmt.Fprintf(w, "uu_freqs=[];\n")
	for i, u := range users {
		normFreq := websdrNormalizeFreq(float64(u.FrequencyHz)/1000.0, websdrBandFor(h.config.Receiver))
		fmt.Fprintf(w, "uu(%d,%q,%d,%.6f);\n",
			i,
			u.DisplayName,
			0, // band not tracked in unified view; use 0 (all-band)
			normFreq,
		)
	}
	// Populate the stats div with throughput matching the real WebSDR format:
	// "Past ~1s: CPUload=N%, X users; audio Y kb/s, waterfall Z kb/s, http W kb/s"
	// We omit CPU load (not available); the JS polls this every 1 s so the
	// elapsed window is approximately 1 second.
	audioKBps, wfKBps, httpKBps := h.websdrThroughputStats()
	statsHTML := fmt.Sprintf("Past ~1s: %d users; audio %.1f kb/s, waterfall %.1f kb/s, http %.1f kb/s",
		audioUsers, audioKBps, wfKBps, httpKBps)
	fmt.Fprintf(w, "if(statsobj)statsobj.innerHTML=%q;\n", statsHTML)
}

// websdrThroughputStats atomically swaps the byte counters and returns kb/s
// for audio, waterfall, and HTTP over the elapsed interval since last call.
func (h *WebSDRHandler) websdrThroughputStats() (audioKBps, wfKBps, httpKBps float64) {
	now := time.Now().UnixNano()
	lastReset := atomic.SwapInt64(&h.statLastReset, now)
	elapsedSec := float64(now-lastReset) / 1e9
	if elapsedSec < 0.001 {
		elapsedSec = 0.001
	}
	audioBytes := atomic.SwapInt64(&h.statAudioBytes, 0)
	wfBytes := atomic.SwapInt64(&h.statWFBytes, 0)
	httpBytes := atomic.SwapInt64(&h.statHTTPBytes, 0)
	audioKBps = float64(audioBytes) / 1024.0 / elapsedSec
	wfKBps = float64(wfBytes) / 1024.0 / elapsedSec
	httpKBps = float64(httpBytes) / 1024.0 / elapsedSec
	return
}

// websdrNormalizeFreq converts a tuning frequency in kHz to a normalized 0–1
// fraction of the band.  The WebSDR frontend's douu() function multiplies this by 1024 to
// get a pixel offset on the band display, so it has to be the same band bandinfo.js
// describes — otherwise every user's marker sits at the wrong place on a receiver wider
// than 30 MHz.
func websdrNormalizeFreq(tuneKHz float64, geom websdrBand) float64 {
	norm := (tuneKHz - geom.StartHz/1000.0) / (geom.WidthHz() / 1000.0)
	if norm < 0 {
		norm = 0
	}
	if norm > 1 {
		norm = 1
	}
	return norm
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~chat (§6.4)
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleChat(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)

	if r.Method == http.MethodPost {
		// POST: add a chat message
		_ = r.ParseForm()
		name := strings.TrimSpace(r.FormValue("name"))
		text := strings.TrimSpace(r.FormValue("text"))
		if name == "" {
			name = "anon"
		}
		// Strip control characters from name and text.
		name = sanitizeChatField(name, 31)
		text = sanitizeChatField(text, 200)
		// HTML-escape both fields: chatnewline() injects them into innerHTML
		// without any client-side escaping, so we must sanitise server-side.
		name = html.EscapeString(name)
		text = html.EscapeString(text)
		if text != "" {
			seq := h.chseq.bump()
			h.chat.add(name, text, seq)
		}
		w.WriteHeader(http.StatusOK)
		return
	}

	// GET: return chat messages since clientChseq
	w.Header().Set("Content-Type", "application/javascript")
	clientChseq, _ := strconv.Atoi(r.URL.Query().Get("chseq"))

	var msgs []string
	if clientChseq == 0 {
		msgs = h.chat.all()
	} else {
		msgs = h.chat.since(clientChseq)
	}

	fmt.Fprintf(w, "chat_chseq=%d;\n", h.chseq.get())
	fmt.Fprintf(w, "chat_msgs=[\n")
	for i, m := range msgs {
		if i > 0 {
			fmt.Fprintf(w, ",\n")
		}
		fmt.Fprintf(w, `"%s"`, jsEscape(m))
	}
	fmt.Fprintf(w, "\n];\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~fetchdx (§6.6)
// ─────────────────────────────────────────────────────────────────────────────

// handleFetchDX serves station info from stationinfo.txt (MINOR-20).
func (h *WebSDRHandler) handleFetchDX(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)
	w.Header().Set("Content-Type", "application/javascript")

	// MINOR-20: read stationinfo.txt from static dir instead of config.Bookmarks
	stationFile := h.findStaticFile("stationinfo.txt")
	if stationFile == "" {
		fmt.Fprintf(w, "stationinfo=[];\n")
		return
	}

	data, err := os.ReadFile(stationFile)
	if err != nil {
		fmt.Fprintf(w, "stationinfo=[];\n")
		return
	}

	fmt.Fprintf(w, "stationinfo=[\n")
	emitStationInfoDX(w, string(data))
	fmt.Fprintf(w, "];\n")
}

// emitStationInfoDX parses stationinfo.txt and emits JS array entries.
// Format: freq_kHz|name|description (one per line, # = comment)
func emitStationInfoDX(w http.ResponseWriter, data string) {
	lines := strings.Split(data, "\n")
	first := true
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.SplitN(line, "|", 3)
		if len(parts) < 2 {
			continue
		}
		freqStr := strings.TrimSpace(parts[0])
		name := strings.TrimSpace(parts[1])
		desc := ""
		if len(parts) >= 3 {
			desc = strings.TrimSpace(parts[2])
		}
		if !first {
			fmt.Fprintf(w, ",\n")
		}
		first = false
		fmt.Fprintf(w, `[%s,"%s","%s"]`,
			freqStr,
			jsDoubleEscape(name),
			jsDoubleEscape(desc),
		)
	}
}

func jsDoubleEscape(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return s
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~histogram (§6.8)
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleHistogram(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)
	w.Header().Set("Content-Type", "application/javascript")

	fmt.Fprintf(w, "histogram=[")
	for i := 0; i < 24; i++ {
		if i > 0 {
			fmt.Fprintf(w, ",")
		}
		fmt.Fprintf(w, "%d", atomic.LoadInt32(&h.histogram[i]))
	}
	fmt.Fprintf(w, "];\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~otherstable (§6.9) — full user table HTML (MINOR-17)
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleOthersTable(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")

	users := h.sessions.GetNonBypassedAudioUsers()

	fmt.Fprintf(w, `<table class="others-table" border="1" cellpadding="3" cellspacing="0">`)
	fmt.Fprintf(w, "<tr><th>#</th><th>Name</th><th>Freq (kHz)</th><th>Protocol</th><th>IP</th></tr>\n")

	for i, u := range users {
		colorClass := websdrUserColors(i)
		fmt.Fprintf(w,
			`<tr class="%s"><td>%d</td><td>%s</td><td>%.3f</td><td>%s</td><td>%s</td></tr>`+"\n",
			colorClass,
			i+1,
			html.EscapeString(u.DisplayName),
			float64(u.FrequencyHz)/1000.0,
			html.EscapeString(u.Protocol),
			html.EscapeString(maskIP(u.ClientIP)),
		)
	}

	// Summary row (MINOR-17)
	fmt.Fprintf(w, `<tr><td colspan="5"><b>Total: %d user(s)</b></td></tr>`, len(users))
	fmt.Fprintf(w, "</table>\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~status (§6.10) — internal diagnostics (MINOR-18)
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleStatus(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")

	users := h.getUsers()
	audioUsers := atomic.LoadInt32(&h.audioUserCount)

	fmt.Fprintf(w, "<html><body>\n")
	fmt.Fprintf(w, "<h2>WebSDR Status</h2>\n")
	fmt.Fprintf(w, "<p>Audio users: %d</p>\n", audioUsers)
	fmt.Fprintf(w, "<p>Tracked users: %d</p>\n", len(users))

	// Per-band detail rows (MINOR-18)
	bandCounts := make(map[int]int)
	for _, u := range users {
		bandCounts[u.band]++
	}
	if len(bandCounts) > 0 {
		fmt.Fprintf(w, "<h3>Per-band user counts</h3>\n")
		fmt.Fprintf(w, "<table border='1'><tr><th>Band</th><th>Users</th></tr>\n")
		for band, count := range bandCounts {
			fmt.Fprintf(w, "<tr><td>%d</td><td>%d</td></tr>\n", band, count)
		}
		fmt.Fprintf(w, "</table>\n")
	}

	// Bandwidth/CPU footer (MINOR-18)
	fmt.Fprintf(w, "<p>CPU: 0%% | Bandwidth: 0 kbps</p>\n")
	fmt.Fprintf(w, "<p>Config serial: %d</p>\n", atomic.LoadInt32(&h.configSerial))
	fmt.Fprintf(w, "</body></html>\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// /~~logbook (§6.7) — stub (FEAT-7)
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleLogbook(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)
	w.Header().Set("Content-Type", "application/javascript")
	// Stub: return empty logbook array
	fmt.Fprintf(w, "logbook=[];\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// /tmp/bandinfo.js — dynamic bootstrap JS for the WebSDR frontend
//
// websdr-base.js reads this file on every page load to discover the available
// bands (nbands, bandinfo[]), the current chseq, and the idle timeout.
// The real WebSDR server generates this from its config at startup; we generate it
// on-the-fly with a single band covering the whole receiver (see websdrBandFor).
//
// Fields per band entry (all required by websdr-base.js):
//   centerfreq   — centre of the band in kHz
//   samplerate   — bandwidth in kHz (used as pixels-per-kHz denominator)
//   tuningstep   — minimum tuning step in kHz (1/32 kHz = 31.25 Hz)
//   maxlinbw     — maximum linear bandwidth in kHz (half samplerate, capped at 4)
//   vfo          — initial VFO frequency in kHz (centre + 10 kHz offset)
//   maxzoom      — maximum zoom level (3 gives 8× zoom)
//   name         — band label shown in the UI
//   scaleimgs    — nested array of frequency-scale PNG paths per zoom level;
//                  we point all entries to "scaleblack.png" (a solid-black
//                  1024×14 placeholder already present in the static dir)
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleBandInfoJS(w http.ResponseWriter, r *http.Request) {
	noCacheHeaders(w)
	w.Header().Set("Content-Type", "application/javascript")

	// A single band covering the whole receiver.
	//
	// Derived, not pinned: the WebSDR client builds its axis from what this hands it
	// (khzperpixel = samplerate/1024, plus centerfreq and maxzoom), so a wider receiver
	// simply gets a wider band. That is the opposite of the KiwiSDR emulation, whose
	// client computes the span itself from the zoom level with no field to override.
	// See websdrBandFor and RECEIVER_SPAN.md.
	geom := websdrBandFor(h.config.Receiver)
	bands := []Band{{Label: "HF", Start: uint64(geom.StartHz), End: uint64(geom.EndHz)}}

	idleMS := 0
	if h.config.Server.SessionTimeout > 0 {
		idleMS = h.config.Server.SessionTimeout * 1000
	}

	chseq := h.chseq.get()

	io.WriteString(w, websdrPageIDJS)
	fmt.Fprintf(w, "var nbands=%d;\n", len(bands))
	fmt.Fprintf(w, "var ini_freq=-1.000000;\n")
	fmt.Fprintf(w, "var ini_mode='';\n")
	fmt.Fprintf(w, "var chseq=%d;\n", chseq)
	fmt.Fprintf(w, "var bandinfo= [\n")

	for i, b := range bands {
		// Every field below comes from geom, and they must all come from the same
		// place. centerfreq and samplerate are the two numbers the client builds its
		// whole axis from (khzperpixel = samplerate/1024), and the scale tiles and the
		// spectrum window are generated from geom too — so a centre taken from one band
		// and a width taken from another silently shifts every label and every bin
		// relative to the dial, which still reads correctly.
		bwKHz := geom.WidthHz() / 1000.0
		centerKHz := geom.CentreHz() / 1000.0 // midpoint of the band
		vfoKHz := centerKHz + 10.0            // default VFO 10 kHz above centre

		// tuningstep: 1/32 kHz (31.25 Hz), matching real WebSDR default
		tuningStep := 1.0 / 32.0

		// maxlinbw: maximum one-sided filter bandwidth in kHz.
		// updbw() in websdr-base.js clamps lo/hi to ±maxlinbw*0.95.
		// We allow 6 kHz (matching the 12 kHz SSB/AM sample rate Nyquist limit).
		maxLinBW := 6.0

		// maxzoom comes from websdrBandFor, which scales it with the span so the deepest
		// zoom is always about 117 kHz wide: 8 (256×) on a 30 MHz receiver, 9 on a 60 MHz
		// one. The maxzoom grid is 1024×2^maxzoom pixels spanning the whole band, and
		// binBW is kept ≥ 500 Hz by halving binCount at deep zoom (applyWaterparamCommand).
		//
		// Both read it from the same place now; it used to be two constants kept in step
		// by a comment.
		maxZoom := geom.MaxZoom

		name := b.Label
		if name == "" {
			name = fmt.Sprintf("band%d", i)
		}

		// scaleimgs: nested array [zoom0:[img0], zoom1:[img0,img1], ...]
		// All entries point to scaleblack.png as a placeholder.
		// The real WebSDR generates rendered frequency-scale PNGs; we use a
		// solid-black image so the UI loads without broken-image icons.
		sep := ""
		if i > 0 {
			sep = ","
		}
		fmt.Fprintf(w, "%s  { centerfreq: %f,\n", sep, centerKHz)
		fmt.Fprintf(w, "    samplerate: %f,\n", bwKHz)
		fmt.Fprintf(w, "    tuningstep: %f,\n", tuningStep)
		fmt.Fprintf(w, "    maxlinbw: %f,\n", maxLinBW)
		fmt.Fprintf(w, "    vfo: %f,\n", vfoKHz)
		fmt.Fprintf(w, "    maxzoom: %d,\n", maxZoom)
		fmt.Fprintf(w, "    name: '%s',\n", strings.ReplaceAll(name, "'", "\\'"))
		fmt.Fprintf(w, "    scaleimgs: [\n")
		for z := 0; z <= maxZoom; z++ {
			numImgs := 1 << uint(z) // zoom 0→1 img, zoom 1→2 imgs, zoom 2→4, …
			fmt.Fprintf(w, "      [")
			for img := 0; img < numImgs; img++ {
				if img > 0 {
					fmt.Fprintf(w, ",")
				}
				fmt.Fprintf(w, `"~~scale?band=%d&zoom=%d&tile=%d"`, i, z, img)
			}
			if z < maxZoom {
				fmt.Fprintf(w, "],\n")
			} else {
				fmt.Fprintf(w, "]]\n")
			}
		}
		fmt.Fprintf(w, "  }\n")
	}

	fmt.Fprintf(w, "];\n")
	fmt.Fprintf(w, "var dxinfoavailable=0;\n")
	if idleMS > 0 {
		fmt.Fprintf(w, "var idletimeout=%d;\n", idleMS)
	} else {
		fmt.Fprintf(w, "var idletimeout=0;\n")
	}
	fmt.Fprintf(w, "var has_mobile=0;\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// Sysop endpoints (§7) — FEAT-8
// All require trusted IP (localhost by default).
// ─────────────────────────────────────────────────────────────────────────────

func (h *WebSDRHandler) handleSysopWaterfallText(w http.ResponseWriter, r *http.Request) {
	if !h.isTrustedIP(getClientIP(r)) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	// POST body: raw waterfall text rows (32 rows × wfWidth bytes)
	body, err := io.ReadAll(io.LimitReader(r.Body, 32*1024+1))
	if err != nil {
		http.Error(w, "read error", http.StatusBadRequest)
		return
	}
	// Split into rows of wfWidth bytes
	wfWidth := 1024
	var rows [][]byte
	for i := 0; i+wfWidth <= len(body); i += wfWidth {
		row := make([]byte, wfWidth)
		copy(row, body[i:i+wfWidth])
		rows = append(rows, row)
	}
	h.wfTextMu.Lock()
	h.wfTextRows = rows
	h.wfTextMu.Unlock()
	w.WriteHeader(http.StatusOK)
}

func (h *WebSDRHandler) handleSysopConfigReload(w http.ResponseWriter, r *http.Request) {
	if !h.isTrustedIP(getClientIP(r)) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	// Bump config serial to signal clients to reload
	atomic.AddInt32(&h.configSerial, 1)
	log.Printf("WebSDR: sysop config reload requested")
	fmt.Fprintf(w, "ok\n")
}

func (h *WebSDRHandler) handleSysopSetConfig(w http.ResponseWriter, r *http.Request) {
	if !h.isTrustedIP(getClientIP(r)) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	_ = r.ParseForm()
	if v := r.FormValue("maxusers"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			h.sysopMaxUsers = n
		}
	}
	if v := r.FormValue("skipmute"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			h.sysopSkipMute = n
		}
	}
	fmt.Fprintf(w, "ok\n")
}

func (h *WebSDRHandler) handleSysopSetDir(w http.ResponseWriter, r *http.Request) {
	if !h.isTrustedIP(getClientIP(r)) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	// Static dir is hardcoded to "websdr" — no runtime override supported.
	fmt.Fprintf(w, "ok\n")
}

func (h *WebSDRHandler) handleSysopChatCensor(w http.ResponseWriter, r *http.Request) {
	if !h.isTrustedIP(getClientIP(r)) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	// Stub: acknowledge the request
	fmt.Fprintf(w, "ok\n")
}

func (h *WebSDRHandler) handleSysopBlockMee(w http.ResponseWriter, r *http.Request) {
	if !h.isTrustedIP(getClientIP(r)) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	_ = r.ParseForm()
	ip := strings.TrimSpace(r.FormValue("ip"))
	if ip != "" && h.ipBanManager != nil {
		_ = h.ipBanManager.BanIP(ip, "sysop block", "websdr-sysop")
		log.Printf("WebSDR: sysop blocked IP %s", ip)
	}
	fmt.Fprintf(w, "ok\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// Static file serving with SSI (§8) — FEAT-9, FEAT-10
// ─────────────────────────────────────────────────────────────────────────────

// handleIndexHTML generates index.html dynamically from the server config so
// that the page title and description reflect the operator's callsign, name,
// location, and antenna without requiring a hand-edited static file.
//
// The body text mirrors the user-supplied description from websdr/index.html;
// the SSI includes (websdr-head.html, websdr-controls.html) are expanded
// inline using the same logic as serveHTMLWithSSI.
func (h *WebSDRHandler) handleIndexHTML(w http.ResponseWriter, r *http.Request) {
	cfg := h.config

	// Build page title: "<Callsign> WebSDR — <Name>, <Location>"
	callsign := cfg.Admin.Callsign
	if callsign == "" {
		callsign = "WebSDR"
	}
	name := cfg.Admin.Name
	location := cfg.Admin.Location
	var titleParts []string
	titleParts = append(titleParts, callsign+" WebSDR")
	if name != "" {
		titleParts = append(titleParts, name)
	}
	if location != "" {
		titleParts = append(titleParts, location)
	}
	title := strings.Join(titleParts, " — ")

	// Build description paragraph from the same config fields as the title.
	// Format: "<Callsign> WebSDR — <Name>, <Location>. Antenna: <Antenna>."
	var descParts []string
	if callsign != "WebSDR" {
		base := callsign + " WebSDR"
		if name != "" {
			base += " — " + name
		}
		if location != "" {
			base += ", " + location
		}
		descParts = append(descParts, base)
	} else if location != "" {
		descParts = append(descParts, "WebSDR in "+location)
	}
	if cfg.Admin.Antenna != "" {
		descParts = append(descParts, "Antenna: "+cfg.Admin.Antenna)
	}
	var description string
	if len(descParts) > 0 {
		description = strings.Join(descParts, ". ") + "."
	} else {
		description = "WebSDR receiver."
	}

	// Expand SSI includes for websdr-head.html and websdr-controls.html.
	expandSSI := func(filename string) string {
		p := h.findStaticFile(filename)
		if p == "" {
			return ""
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return ""
		}
		return string(data)
	}

	head := expandSSI("websdr-head.html")
	controlsHTML, missedControls := websdrPatchControlsHTML([]byte(expandSSI("websdr-controls.html")))
	if len(missedControls) > 0 {
		websdrControlsHTMLWarnOnce.Do(func() {
			log.Printf("WebSDR: websdr-controls.html not patched (%v); the Speed selector will disagree with the waterfall", missedControls)
		})
	}
	controls := string(controlsHTML)

	// Get the public URL for the UberSDR frontend link.
	publicURL := cfg.InstanceReporting.ConstructPublicURL()

	// Render the page.  Structure is identical to the original index.html so
	// that all existing JS (bodyonload, etc.) continues to work.
	page := `<!DOCTYPE HTML>
<meta http-equiv="Content-Type" content="text/html;charset=utf-8">
<title>` + html.EscapeString(title) + `</title>
` + head + `
</head>

<body onload=bodyonload()>

This SDR runs <a href="https://ubersdr.org">UberSDR</a>. It uses the <a href="http://www.websdr.org">WebSDR</a> frontend.
` + html.EscapeString(description) + `
<br>You can also visit the <a href="` + html.EscapeString(publicURL) + `">UberSDR frontend</a> for this receiver.
<p>
<hr>

<div style="display: block; position: fixed; top: 0px; left: 0px; width: 100%; height: 100%; background: rgba(0, 0, 0, 0.5); z-index: 1000;" id="audiostartbutton">
	 <div class="ctl" style="margin:50px; padding:20px;">
	   Click here to start audio:
	   <input type="button" value="start audio" onclick="audio_start()">
	   <script>
	    function audio_start()
	    {
	     if (!document.ct) document.ct= new (window.AudioContext || window.webkitAudioContext)();
	     var s = document.ct.createBufferSource();
	     s.connect(document.ct.destination);
	     document.ct.resume();
	     try { s.start(0); } catch(e) { s.noteOn(0); }
	     var e = document.getElementById("audiostartbutton");
	     e.style.display = (e.style.display == 'block') ? 'none' : 'block';
	     }
	   </script>
	 </div>
</div>

` + controls + `

</body>
</html>
`

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	noCacheHeaders(w)
	fmt.Fprint(w, page)
}

// For .html files, SSI directives (<!--#include virtual="..." -->) are processed.
func (h *WebSDRHandler) serveStaticFile(w http.ResponseWriter, r *http.Request) {
	// Sanitise path
	urlPath := r.URL.Path
	if urlPath == "/" {
		urlPath = "/index.html"
	}
	// Strip leading slash and clean
	name := filepath.Clean(strings.TrimPrefix(urlPath, "/"))
	if strings.Contains(name, "..") {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	// FEAT-10: two-directory search
	filePath := h.findStaticFile(name)
	if filePath == "" {
		http.NotFound(w, r)
		return
	}

	// FEAT-9: SSI processing for HTML files
	ext := strings.ToLower(filepath.Ext(filePath))
	if ext == ".html" || ext == ".htm" {
		h.serveHTMLWithSSI(w, r, filePath)
		return
	}

	http.ServeFile(w, r, filePath)
}

// serveHTMLWithSSI reads an HTML file and processes <!--#include virtual="..." --> and
// <!--#include file="..." --> directives (both forms are used by WebSDR HTML files).
func (h *WebSDRHandler) serveHTMLWithSSI(w http.ResponseWriter, r *http.Request, filePath string) {
	data, err := os.ReadFile(filePath)
	if err != nil {
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return
	}

	content := string(data)

	// Process SSI includes: <!--#include virtual="path" --> or <!--#include file="path" -->
	ssiRe := regexp.MustCompile(`<!--#include\s+(?:virtual|file)="([^"]+)"\s*-->`)
	content = ssiRe.ReplaceAllStringFunc(content, func(match string) string {
		sub := ssiRe.FindStringSubmatch(match)
		if len(sub) < 2 {
			return ""
		}
		includePath := filepath.Clean(strings.TrimPrefix(sub[1], "/"))
		if strings.Contains(includePath, "..") {
			return ""
		}
		incFile := h.findStaticFile(includePath)
		if incFile == "" {
			return ""
		}
		incData, err := os.ReadFile(incFile)
		if err != nil {
			return ""
		}
		return string(incData)
	})

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	noCacheHeaders(w)
	fmt.Fprint(w, content)
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper functions
// ─────────────────────────────────────────────────────────────────────────────

// filterWebSDRAudioUsers is a placeholder — actual user tracking is done via
// the WebSDRHandler.users map. This function is kept for potential future use.
func filterWebSDRAudioUsers(_ *SessionManager) []*Session {
	return nil
}

// websdrNormFreq formats a frequency in kHz as a JS number string.
func websdrNormFreq(kHz float64) string {
	if kHz == float64(int64(kHz)) {
		return fmt.Sprintf("%.0f", kHz)
	}
	return fmt.Sprintf("%.3f", kHz)
}

// maskIP masks the last two octets of an IPv4 address (or equivalent for IPv6)
// for privacy, matching the reference WebSDR implementation.
func maskIP(ip string) string {
	// Strip port if present
	if host, _, err := net.SplitHostPort(ip); err == nil {
		ip = host
	}
	if ip == "" {
		return "-"
	}
	// Strip IPv4-mapped IPv6 prefix
	ip = strings.TrimPrefix(ip, "::ffff:")
	// IPv4: mask last two octets → a.b.x.x
	parts := strings.Split(ip, ".")
	if len(parts) == 4 {
		return parts[0] + "." + parts[1] + ".x.x"
	}
	// IPv6: remove last two colon-separated groups → prefix:x:x
	if strings.Contains(ip, ":") {
		last := strings.LastIndex(ip, ":")
		if last > 0 {
			trimmed := ip[:last]
			prev := strings.LastIndex(trimmed, ":")
			if prev > 0 {
				return trimmed[:prev] + ":x:x"
			}
			return trimmed + ":x"
		}
	}
	return ip
}

// websdrUserColors returns a CSS class name for alternating row colours.
func websdrUserColors(idx int) string {
	colors := []string{"row-even", "row-odd"}
	return colors[idx%len(colors)]
}

// websdrOrgStatusID returns a stable 12-hex-char receiver ID for the
// Set-Cookie: ID= header in /~~orgstatus responses.
// The real WebSDR binary uses the NIC MAC address; we derive a stable
// 6-byte value from the instance UUID (first 4 bytes of SHA-256 + 2 zero bytes).
func websdrOrgStatusID(cfg *Config) string {
	key := cfg.InstanceReporting.InstanceUUID
	if key == "" {
		return "000000000000"
	}
	h := sha256.Sum256([]byte("ubersdr-websdr-id:" + key))
	return fmt.Sprintf("%02x%02x%02x%02x0000", h[0], h[1], h[2], h[3])
}
