package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"runtime"

	"github.com/gdamore/tcell/v2"
)

// Admit is CheckConnection, and the human check when the receiver wants one. ask
// is told where to do it, and whether a browser was opened there.
func (c *Client) Admit(ctx context.Context, ask func(link string, opened bool)) error {
	err := c.CheckConnection()
	var check *humanCheckError
	if !errors.As(err, &check) {
		return err
	}
	link := check.PageURL()
	ask(link, openBrowser(link) == nil)
	if err := check.Wait(ctx, c.httpClient(), userAgent); err != nil {
		return err
	}
	return c.CheckConnection()
}

// openBrowser is a variable for the tests. Over ssh it would open on the wrong
// computer, and with no desktop some systems start a browser in the terminal,
// on top of this program.
var openBrowser = func(link string) error {
	if os.Getenv("SSH_CONNECTION") != "" || os.Getenv("SSH_TTY") != "" {
		return errors.New("no browser over ssh")
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", link)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", link)
	default:
		if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
			return errors.New("no desktop")
		}
		cmd = exec.Command("xdg-open", link)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait() //nolint:errcheck
	return nil
}

// humanPrompt is what is on screen while the check is waited for.
type humanPrompt struct {
	link   string
	opened bool
}

func (p humanPrompt) Draw(s tcell.Screen) {
	w, h := s.Size()
	bg := tcell.NewRGBColor(28, 28, 38)
	text := tcell.StyleDefault.Foreground(tcell.NewRGBColor(220, 220, 235)).Background(bg)
	title := text.Foreground(tcell.NewRGBColor(255, 205, 90)).Bold(true)
	link := text.Foreground(tcell.NewRGBColor(125, 211, 252)).Url(p.link)

	what := "Open this link in a web browser to do it:"
	if p.opened {
		what = "It should have opened in your web browser. If not, open this link:"
	}
	type line struct {
		text  string
		style tcell.Style
	}
	lines := []line{{"", text}, {" This receiver needs a quick human check", title}, {"", text}}
	add := func(t string) {
		for _, l := range wrapText(t, max(w-2, 1)) {
			lines = append(lines, line{" " + l, text})
		}
	}
	add(what)
	lines = append(lines, line{"", text})
	// From the left edge and with nothing beside it, so that it can be copied.
	for r := []rune(p.link); len(r) > 0 && w > 0; {
		n := min(len(r), w)
		lines = append(lines, line{string(r[:n]), link})
		r = r[n:]
	}
	lines = append(lines, line{"", text})
	add("To copy it, hold Shift while selecting (Option on a Mac).")
	add("You will be connected as soon as it is done. Press i for another receiver, q to quit.")
	lines = append(lines, line{"", text})

	y := max((h-len(lines))/2, 0)
	for i, l := range lines {
		drawText(s, 0, y+i, text, padTo("", w))
		drawText(s, 0, y+i, l.style, l.text)
	}
}
