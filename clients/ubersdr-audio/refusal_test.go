package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

// The reason a server gives for not playing has to reach the window.
func TestRefusalReasonIsShown(t *testing.T) {
	newHumanStub(t) // its own place for passes
	const reason = "Mode 'iq192' is only available for authorized IPs or with valid password"
	for name, ws := range map[string]http.HandlerFunc{
		"after the upgrade": func(w http.ResponseWriter, r *http.Request) {
			conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			_ = conn.WriteJSON(map[string]string{"type": "error", "error": reason})
		},
		"instead of it": func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, reason, http.StatusBadRequest)
		},
	} {
		mux := http.NewServeMux()
		mux.HandleFunc("/connection", func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"allowed":true}`))
		})
		mux.HandleFunc("/ws", ws)
		srv := httptest.NewServer(mux)
		_, r := startHumanRun(&humanStub{Server: srv})
		r.wait(t, name, func() bool { return len(r.states) > 1 && r.state() == StateError })
		if !strings.Contains(r.last, reason) {
			t.Errorf("%s: %q", name, r.last)
		}
		srv.Close()
	}
}
