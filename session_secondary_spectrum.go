package main

// Simultaneous spectra: one listener watching a spectrum and waterfall per VFO.
//
// The v2 interface can show a tile per VFO -- the main receiver and each VFO
// listened to alongside it -- and every tile needs its own view of the band, so
// it needs its own spectrum session.  Spectrum 0 is the listener's ordinary
// spectrum, the "primary", and nothing about it changes.  Spectra 1..N-1 are
// secondary spectrum sessions on the same user_session_id, and they follow the
// rules secondary audio sessions do (session_secondary_audio.go):
//
//   - N is the same number: server.audio_vfos, via AudioVFOLimit.  One setting
//     says how many VFOs a listener may have, and a VFO may be heard, seen or
//     both.  The client is told it as `vfos` in the /connection reply already.
//   - They exist only alongside a live *primary spectrum*.  They are refused
//     without one, and reapOrphanedSecondarySpectra tears them down once it has
//     been gone for secondaryOrphanGrace -- long enough to ride out the primary
//     reconnecting, which goes through DestroySession on the old primary and so
//     must not cascade.
//   - They are not users.  The primary already holds the UUID's slot against
//     max_sessions and max_sessions_ip, so a secondary is not counted again, is
//     not logged as a connect, and starts no spectrum-only eviction timer.
//   - They are never pinged, so the idle sweep skips them (it skips every
//     IsSecondary session); their lifetime is the primary's.
//   - Each is a radiod spectrum channel of its own once it leaves the default
//     view, which is the real cost of this, and why it counts against the
//     radiod channel cap like any other.

import (
	"errors"
	"fmt"
	"log"
	"time"
)

// errSecondarySpectrumNoPrimary is the refusal a client should treat as "try
// again once the main spectrum is back", not as a hard failure.
var errSecondarySpectrumNoPrimary = errors.New("No primary spectrum session for this user; connect the main spectrum first")

// checkSecondarySpectrumLocked is the session-state half of admitting a
// secondary spectrum: the index must be within this listener's VFO allowance
// and the UUID must have a live primary spectrum.  Caller holds sm.mu.
func (sm *SessionManager) checkSecondarySpectrumLocked(clientIP, userSessionID, password string, vfo int) error {
	if userSessionID == "" {
		return fmt.Errorf("Additional VFOs require a user_session_id")
	}
	if limit := sm.config.Server.AudioVFOLimit(clientIP, password); vfo >= limit {
		return fmt.Errorf("This receiver allows %d VFOs", limit)
	}
	if _, ok := sm.uuidSpectrumSessions[userSessionID]; !ok {
		return errSecondarySpectrumNoPrimary
	}
	return nil
}

// CreateSecondarySpectrumSession creates spectrum session vfo (1..N-1) for a
// listener who already has a primary spectrum.  See the top of this file.
func (sm *SessionManager) CreateSecondarySpectrumSession(sourceIP, clientIP, userSessionID, password string, vfo int) (*Session, error) {
	if vfo < 1 {
		return nil, fmt.Errorf("secondary VFO index must be 1 or more, got %d", vfo)
	}
	return sm.createSpectrumSession(sourceIP, clientIP, userSessionID, password, vfo)
}

// reapOrphanedSecondarySpectra destroys the secondary spectra of any UUID that
// has had no primary spectrum for secondaryOrphanGrace.  Run from cleanupLoop.
func (sm *SessionManager) reapOrphanedSecondarySpectra() {
	sm.reapOrphanedSecondarySpectraAt(time.Now())
}

// reapOrphanedSecondarySpectraAt is reapOrphanedSecondarySpectra against a
// given clock.  The orphan clock starts the first time a pass finds the UUID
// without a primary, exactly as reapOrphanedSecondariesAt does for audio.
func (sm *SessionManager) reapOrphanedSecondarySpectraAt(now time.Time) {
	var toDestroy []string

	sm.mu.Lock()
	for uuid, byVFO := range sm.uuidSecondarySpectra {
		if _, ok := sm.uuidSpectrumSessions[uuid]; ok {
			delete(sm.spectrumOrphanSince, uuid)
			continue
		}
		since, seen := sm.spectrumOrphanSince[uuid]
		if !seen {
			sm.spectrumOrphanSince[uuid] = now
			continue
		}
		if now.Sub(since) < secondaryOrphanGrace {
			continue
		}
		for _, id := range byVFO {
			toDestroy = append(toDestroy, id)
		}
	}
	sm.mu.Unlock()

	for _, id := range toDestroy {
		log.Printf("Tearing down secondary spectrum session %s: its user has had no primary spectrum for over %v", id, secondaryOrphanGrace)
		_ = sm.DestroySession(id)
	}
}
