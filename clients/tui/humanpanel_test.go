package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/gdamore/tcell/v2"
)

func humanClient(t *testing.T, s *humanStub) *Client {
	t.Helper()
	c, err := NewClient(strings.TrimPrefix(s.URL, "http://"), false, "")
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestAdmitDoesTheHumanCheckOnce(t *testing.T) {
	s := newHumanStub(t)
	old := openBrowser
	defer func() { openBrowser = old }()
	var pages []string
	openBrowser = func(link string) error { pages = append(pages, link); return errors.New("none here") }

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for i := range 2 { // the second time, as after a restart, with the saved pass
		err := humanClient(t, s).Admit(ctx, func(link string, opened bool) {
			if link != s.URL+"/human?c=CHAL-_1" || opened {
				t.Errorf("asked to open %q, opened %v", link, opened)
			}
			s.set(func() { s.done = true })
		})
		if err != nil {
			t.Fatalf("round %d: %v", i, err)
		}
	}
	if asked, _ := s.counts(); len(pages) != 1 || asked != 3 {
		t.Errorf("%d pages opened, /connection asked %d times; want 1 and 3", len(pages), asked)
	}
}

func TestAdmitGivesUpWhenAnotherReceiverIsPicked(t *testing.T) {
	s := newHumanStub(t)
	old := openBrowser
	defer func() { openBrowser = old }()
	openBrowser = func(string) error { return nil }
	ctx, cancel := context.WithCancel(context.Background())
	if err := humanClient(t, s).Admit(ctx, func(string, bool) { cancel() }); !errors.Is(err, context.Canceled) {
		t.Errorf("err %v", err)
	}
}

// The link has to be whole, and alone on its rows, on any terminal.
func TestHumanPromptShowsTheWholeLink(t *testing.T) {
	link := "https://receiver.tunnel.ubersdr.org/human?c=" + strings.Repeat("Ab3-_", 8) + "xyz"
	for _, size := range [][2]int{{120, 40}, {80, 24}, {60, 20}, {40, 30}} {
		for _, opened := range []bool{true, false} {
			screen := tcell.NewSimulationScreen("UTF-8")
			if err := screen.Init(); err != nil {
				t.Fatal(err)
			}
			screen.SetSize(size[0], size[1])
			humanPrompt{link, opened}.Draw(screen)
			screen.Show()
			cells, w, h := screen.GetContents()
			var rows []string
			for y := range h {
				var b strings.Builder
				for x := range w {
					if r := cells[y*w+x].Runes; len(r) > 0 {
						b.WriteRune(r[0])
					} else {
						b.WriteByte(' ')
					}
				}
				rows = append(rows, strings.TrimRight(b.String(), " "))
			}
			all := strings.Join(rows, "")
			if !strings.Contains(all, link) {
				t.Errorf("%v: no whole link in\n%s", size, strings.Join(rows, "\n"))
			}
			if !strings.Contains(all, "human check") || !strings.Contains(all, "for another receiver") {
				t.Errorf("%v: text missing in\n%s", size, strings.Join(rows, "\n"))
			}
			if size[0] == 80 {
				t.Log("\n" + strings.Join(rows, "\n"))
			}
			screen.Fini()
		}
	}
}
