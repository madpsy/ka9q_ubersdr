package main

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

// collidingRotctld answers like a rotctld that another client is also using: the next `refuse` commands are
// answered "RPRT -8" (the rotator's answer garbled on the serial line), the rest properly.
type collidingRotctld struct {
	ln     net.Listener
	mu     sync.Mutex
	refuse int
	asked  []string
}

func newCollidingRotctld(t *testing.T, refuse int) *collidingRotctld {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &collidingRotctld{ln: ln, refuse: refuse}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(conn)
		}
	}()
	return f
}

func (f *collidingRotctld) serve(conn net.Conn) {
	defer conn.Close()
	r := bufio.NewReader(conn)
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		cmd := strings.TrimSpace(line)
		f.mu.Lock()
		f.asked = append(f.asked, cmd)
		refused := f.refuse > 0
		if refused {
			f.refuse--
		}
		f.mu.Unlock()
		switch {
		case refused:
			fmt.Fprint(conn, "RPRT -8\n")
		case cmd == "p":
			fmt.Fprint(conn, "186.00\n0.00\n")
		default:
			fmt.Fprint(conn, "RPRT 0\n")
		}
	}
}

func (f *collidingRotctld) client(t *testing.T) *RotctlClient {
	t.Helper()
	addr := f.ln.Addr().(*net.TCPAddr)
	c := NewRotctlClient("127.0.0.1", addr.Port)
	if err := c.Connect(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Disconnect() })
	return c
}

func (f *collidingRotctld) commands() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.asked...)
}

// One collision: asked again after a random 100–400 ms, and the position read.
func TestRotctlPositionRetriedAfterCollision(t *testing.T) {
	f := newCollidingRotctld(t, 1)
	c := f.client(t)
	start := time.Now()
	pos, err := c.GetPosition()
	if err != nil {
		t.Fatalf("GetPosition: %v", err)
	}
	if pos.Azimuth != 186 || pos.Elevation != 0 {
		t.Fatalf("position %+v, want 186/0", pos)
	}
	if took := time.Since(start); took < collisionRetryMin {
		t.Fatalf("retried after %s, want at least %s", took, collisionRetryMin)
	}
	if got := f.commands(); len(got) != 2 {
		t.Fatalf("commands %q, want p twice", got)
	}
}

// Two in a row: the error is rotctld's own, said as such, and there is no third try.
func TestRotctlPositionFailsAfterSecondCollision(t *testing.T) {
	f := newCollidingRotctld(t, 2)
	c := f.client(t)
	_, err := c.GetPosition()
	var re *rotctldError
	if !errors.As(err, &re) || re.code != -8 {
		t.Fatalf("error %v, want rotctld RPRT -8", err)
	}
	if want := "rotctld error: RPRT -8 (protocol error)"; err.Error() != want {
		t.Fatalf("error %q, want %q", err, want)
	}
	if got := f.commands(); len(got) != 2 {
		t.Fatalf("commands %q, want p twice", got)
	}
}

func TestRotctlSetPositionRetriedAfterCollision(t *testing.T) {
	f := newCollidingRotctld(t, 1)
	c := f.client(t)
	if err := c.SetPosition(176.3, 0); err != nil {
		t.Fatalf("SetPosition: %v", err)
	}
	if got := f.commands(); len(got) != 2 || got[0] != "P 176 0" || got[1] != "P 176 0" {
		t.Fatalf("commands %q, want P 176 0 twice", got)
	}
}

func TestRotctlCollided(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{&rotctldError{-8}, true},
		{&rotctldError{-5}, true},
		{&rotctldError{-6}, true},
		{&rotctldError{-12}, false}, // out of range: asking again won't help
		{fmt.Errorf("%w: got: RPRT", errGarbledReply), true},
		{errors.New("not connected to rotctld"), false},
		{nil, false},
	} {
		if got := collided(tc.err); got != tc.want {
			t.Errorf("collided(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}
