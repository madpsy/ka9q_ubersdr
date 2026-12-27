package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"log"
	"net/netip"
	"sync"
	"time"
)

// Limits guessing of server.bypass_password.
//
// Every place that takes a password from a client calls CheckBypassPassword:
// /connection, the audio and spectrum websockets, and the User-Agent ban check,
// which sees every HTTP request. IsIPTimeoutBypassed does not, because it is
// also asked about sessions that are already admitted, and those must not lose
// their bypass when somebody else at the same address starts guessing.
//
// Different wrong passwords are counted, not attempts, so a client that keeps
// retrying an out-of-date saved password does not lock its owner out.
const (
	bypassGuessMax    = 10
	bypassGuessWindow = 15 * time.Minute
)

type bypassPasswordResult int

const (
	bypassPasswordNone   bypassPasswordResult = iota // none given, or none configured
	bypassPasswordOK                                 // correct
	bypassPasswordWrong                              // wrong
	bypassPasswordLocked                             // not looked at: too many wrong ones from this address
)

type bypassGuesses struct {
	since time.Time
	wrong map[[sha256.Size]byte]struct{}
}

type bypassGuessLimiter struct {
	mu   sync.Mutex
	seen map[string]*bypassGuesses
	now  func() time.Time
}

func newBypassGuessLimiter() *bypassGuessLimiter {
	return &bypassGuessLimiter{seen: make(map[string]*bypassGuesses), now: time.Now}
}

var bypassGuessLimit = newBypassGuessLimiter()

// CheckBypassPassword checks a password supplied by the client at ip.
func (sc *ServerConfig) CheckBypassPassword(ip, password string) bypassPasswordResult {
	return bypassGuessLimit.check(ip, password, sc.BypassPassword)
}

// VettedBypassPassword returns password, or "" while the address is locked, for
// callers that carry on without the bypass rather than refuse.
func (sc *ServerConfig) VettedBypassPassword(ip, password string) string {
	if sc.CheckBypassPassword(ip, password) == bypassPasswordLocked {
		return ""
	}
	return password
}

func (l *bypassGuessLimiter) check(ip, password, want string) bypassPasswordResult {
	if password == "" || want == "" {
		return bypassPasswordNone
	}
	key := bypassGuessKey(ip)

	// One lock around looking and counting, so that parallel guesses cannot
	// all be let through on the same count.
	l.mu.Lock()
	defer l.mu.Unlock()

	now := l.now()
	g := l.seen[key]
	if g != nil && now.Sub(g.since) >= bypassGuessWindow {
		delete(l.seen, key)
		g = nil
	}
	// Even the right password is refused while locked. Answering it would tell
	// a guesser when they had found it.
	if g != nil && len(g.wrong) >= bypassGuessMax {
		return bypassPasswordLocked
	}
	if sameSecret(password, want) {
		return bypassPasswordOK
	}
	if g == nil {
		l.dropExpired(now)
		g = &bypassGuesses{since: now, wrong: make(map[[sha256.Size]byte]struct{})}
		l.seen[key] = g
	}
	before := len(g.wrong)
	g.wrong[sha256.Sum256([]byte(password))] = struct{}{}
	if len(g.wrong) == bypassGuessMax && before < bypassGuessMax {
		log.Printf("Bypass password: %d different wrong passwords from %s, refusing passwords from it until %s",
			bypassGuessMax, key, g.since.Add(bypassGuessWindow).Format("15:04:05"))
	}
	return bypassPasswordWrong
}

// dropExpired keeps the map from growing without end.
func (l *bypassGuessLimiter) dropExpired(now time.Time) {
	if len(l.seen) < 1000 {
		return
	}
	for k, g := range l.seen {
		if now.Sub(g.since) >= bypassGuessWindow {
			delete(l.seen, k)
		}
	}
}

// bypassGuessKey is the address, or its /64 for IPv6, where one client can use
// any address in its network.
func bypassGuessKey(ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	a = a.Unmap().WithZone("")
	if a.Is6() {
		p, _ := a.Prefix(64)
		return p.String()
	}
	return a.String()
}

// sameSecret compares without its timing showing how much of got was right.
func sameSecret(got, want string) bool {
	a, b := sha256.Sum256([]byte(got)), sha256.Sum256([]byte(want))
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}
