package main

import (
	"encoding/binary"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	opus "gopkg.in/hraban/opus.v2"
)

func TestPacketMsFor(t *testing.T) {
	for _, c := range []struct{ in, want int }{
		{0, 20}, {-5, 20}, {1, 20}, {20, 20}, {29, 20},
		{31, 40}, {40, 40}, {49, 40},
		{51, 60}, {60, 60}, {120, 60}, {100000, 60},
	} {
		if got := packetMsFor(c.in); got != c.want {
			t.Errorf("packetMsFor(%d) = %d, want %d", c.in, got, c.want)
		}
	}
	for _, c := range []struct {
		in   string
		want int
	}{{"", 20}, {"60", 60}, {"40", 40}, {"junk", 20}, {"-1", 20}} {
		if got := parsePacketMs(c.in); got != c.want {
			t.Errorf("parsePacketMs(%q) = %d, want %d", c.in, got, c.want)
		}
	}
	var nilCell *PacketMsCell
	if got := nilCell.Get(); got != 20 {
		t.Errorf("nil cell = %d, want 20", got)
	}
}

func TestAudioBatch(t *testing.T) {
	s := &Session{}
	var b audioBatch
	if !b.empty() {
		t.Fatal("new batch not empty")
	}
	block := make([]byte, 12000/50*2)
	now := time.Now()
	b.add("opus", s, block, 1000, 5000, 12000, 1, -50, -90, now)
	b.add("opus", s, block, 2000, 5240, 12000, 1, -40, -80, now)
	if b.ts != 1000 {
		t.Errorf("ts = %d, want the first block's", b.ts)
	}
	if b.power != -40 || b.noise != -80 {
		t.Errorf("quality = %v/%v, want the latest block's", b.power, b.noise)
	}
	if b.full(60) {
		t.Error("40 ms reported full at 60")
	}
	if !b.full(40) {
		t.Error("40 ms not full at 40")
	}
	// Two 240-frame blocks from 5000: the next is 5480.
	if !b.joins("opus", s, 12000, 1, 5480) {
		t.Error("the next block refused")
	}
	for _, c := range []struct {
		name     string
		format   string
		owner    *Session
		rate, ch int
		rtp      uint32
	}{
		{"format", "pcm", s, 12000, 1, 5480},
		{"session", "opus", &Session{}, 12000, 1, 5480},
		{"rate", "opus", s, 24000, 1, 5480},
		{"channels", "opus", s, 12000, 2, 5480},
		{"block after a gap", "opus", s, 12000, 1, 5720},
		{"repeated block", "opus", s, 12000, 1, 5240},
	} {
		if b.joins(c.format, c.owner, c.rate, c.ch, c.rtp) {
			t.Errorf("%s accepted into the batch", c.name)
		}
	}
	// Stereo counts frames, not samples, as radiod's timestamps do; and the
	// count wraps with them.
	var st audioBatch
	st.add("pcm", s, make([]byte, 100*2*2), 0, 0xffffffc0, 12000, 2, 0, 0, now)
	if !st.joins("pcm", s, 12000, 2, 0x24) {
		t.Errorf("stereo: next = %#x, want 0x24", st.nextRTP)
	}
	b.reset()
	if !b.empty() || b.owner != nil {
		t.Error("reset left the batch holding something")
	}
}

// opusFrames is how many frames an Opus packet holds, from its TOC byte
// (RFC 6716 section 3.1).
func opusFrames(p []byte) int {
	switch p[0] & 3 {
	case 0:
		return 1
	case 1, 2:
		return 2
	default:
		return int(p[1] & 0x3f)
	}
}

// audioStreamTest runs the real streamAudio against an in-process WebSocket.
type audioStreamTest struct {
	t       *testing.T
	session *Session
	cell    *PacketMsCell
	client  *websocket.Conn
	done    chan struct{}
	ts      int64
	rtp     uint32
}

func newAudioStreamTest(t *testing.T, format, mode string, rate, channels, packetMs int) *audioStreamTest {
	t.Helper()
	cfg := &Config{}
	wsh := &WebSocketHandler{config: cfg}
	session := &Session{
		ID:                "packet-ms-test",
		Mode:              mode,
		SampleRate:        rate,
		Channels:          channels,
		AudioChan:         make(chan AudioPacket, 64),
		Done:              make(chan struct{}),
		AudioGateMinSNR:   -999,
		AudioGateMinPower: -999,
	}
	at := &audioStreamTest{
		t:       t,
		session: session,
		cell:    NewPacketMsCell(packetMs),
		done:    make(chan struct{}),
		ts:      1_700_000_000_000_000_000,
	}
	holder := &sessionHolder{session: session}
	up := websocket.Upgrader{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		wsh.streamAudio(&wsConn{conn: c}, holder, at.done, format, 4, NewLossyMarginCell(0), at.cell)
	}))
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		srv.Close()
		t.Fatal(err)
	}
	at.client = c
	t.Cleanup(func() {
		close(at.done)
		c.Close()
		srv.Close()
	})
	return at
}

// feed sends n consecutive 20 ms blocks at rate, a tone so a lossless round
// trip has something to compare, and returns the samples sent.
func (at *audioStreamTest) feed(n, rate, channels int) []int16 {
	at.t.Helper()
	per := rate / 50 * channels
	var sent []int16
	for i := 0; i < n; i++ {
		pcm := make([]byte, per*2)
		for j := 0; j < per; j++ {
			v := int16(8000 * math.Sin(float64(len(sent)+j)*0.05))
			binary.BigEndian.PutUint16(pcm[j*2:], uint16(v))
			sent = append(sent, v)
		}
		select {
		case at.session.AudioChan <- AudioPacket{PCMData: pcm, SampleRate: rate, GPSTimeNs: at.ts, RTPTimestamp: at.rtp}:
		case <-time.After(time.Second):
			at.t.Fatal("timed out feeding audio")
		}
		at.ts += 20_000_000
		at.rtp += uint32(rate / 50)
	}
	return sent
}

// lose skips n 20 ms blocks at rate, as a dropped run does: the timestamps
// move on, nothing is sent.
func (at *audioStreamTest) lose(n, rate int) {
	at.ts += int64(n) * 20_000_000
	at.rtp += uint32(n * rate / 50)
}

// read returns the next binary message, failing after wait.
func (at *audioStreamTest) read(wait time.Duration) []byte {
	at.t.Helper()
	at.client.SetReadDeadline(time.Now().Add(wait))
	for {
		mt, msg, err := at.client.ReadMessage()
		if err != nil {
			at.t.Fatalf("no message: %v", err)
		}
		if mt == websocket.BinaryMessage {
			return msg
		}
	}
}

// expectNone fails if a binary message arrives within wait.
func (at *audioStreamTest) expectNone(wait time.Duration) {
	at.t.Helper()
	at.client.SetReadDeadline(time.Now().Add(wait))
	for {
		mt, msg, err := at.client.ReadMessage()
		if err != nil {
			return
		}
		if mt == websocket.BinaryMessage {
			at.t.Fatalf("unexpected %d-byte message", len(msg))
		}
	}
}

// opusMessage decodes one Opus v4 message: header, frame count, and decoded
// sample count per channel.
type opusMessage struct {
	h       PCMv4Header
	frames  int
	samples int
}

func decodeOpusMessage(t *testing.T, hd *PCMv4HeaderDecoder, msg []byte) opusMessage {
	t.Helper()
	h, off, err := hd.DecodeOpus(msg)
	if err != nil {
		t.Fatalf("header: %v", err)
	}
	data := msg[off:]
	dec, err := opus.NewDecoder(h.SampleRate, h.Channels)
	if err != nil {
		t.Fatal(err)
	}
	pcm := make([]int16, 5760*h.Channels)
	n, err := dec.Decode(data, pcm)
	if err != nil {
		t.Fatalf("opus decode: %v", err)
	}
	return opusMessage{h: h, frames: opusFrames(data), samples: n}
}

// A client that asks for 60 ms gets one standard Opus packet per three
// blocks: three 20 ms frames that decode to 60 ms, stamped with the first
// block's capture time.
func TestStreamAudioOpus60ms(t *testing.T) {
	at := newAudioStreamTest(t, "opus", "usb", 12000, 1, 60)
	first := at.ts
	at.feed(6, 12000, 1)
	hd := NewPCMv4HeaderDecoder()
	for i := 0; i < 2; i++ {
		m := decodeOpusMessage(t, hd, at.read(2*time.Second))
		if m.frames != 3 || m.samples != 720 {
			t.Fatalf("packet %d: %d frames, %d samples; want 3 frames of 720 samples", i, m.frames, m.samples)
		}
		if want := uint64(first) + uint64(i)*60_000_000; m.h.TimestampNanos != want {
			t.Errorf("packet %d: timestamp %d, want %d", i, m.h.TimestampNanos, want)
		}
	}
	at.expectNone(50 * time.Millisecond)
}

// Without packet_ms nothing changes: one 20 ms packet per block.
func TestStreamAudioOpusDefault20ms(t *testing.T) {
	at := newAudioStreamTest(t, "opus", "usb", 12000, 1, 0)
	at.feed(3, 12000, 1)
	hd := NewPCMv4HeaderDecoder()
	for i := 0; i < 3; i++ {
		m := decodeOpusMessage(t, hd, at.read(2*time.Second))
		if m.frames != 1 || m.samples != 240 {
			t.Fatalf("packet %d: %d frames, %d samples; want one of 240", i, m.frames, m.samples)
		}
	}
}

// A new sample rate sends the batch at once, short, at the rate it was
// captured at, before the encoder is rebuilt for the new one.
func TestStreamAudioOpusRateChangeFlushes(t *testing.T) {
	at := newAudioStreamTest(t, "opus", "usb", 12000, 1, 60)
	at.feed(2, 12000, 1)
	at.feed(3, 24000, 1)
	hd := NewPCMv4HeaderDecoder()
	m := decodeOpusMessage(t, hd, at.read(2*time.Second))
	if m.h.SampleRate != 12000 || m.frames != 2 || m.samples != 480 {
		t.Fatalf("first packet: %d Hz, %d frames, %d samples; want 40 ms at 12 kHz", m.h.SampleRate, m.frames, m.samples)
	}
	m = decodeOpusMessage(t, hd, at.read(2*time.Second))
	if m.h.SampleRate != 24000 || m.frames != 3 || m.samples != 1440 {
		t.Fatalf("second packet: %d Hz, %d frames, %d samples; want 60 ms at 24 kHz", m.h.SampleRate, m.frames, m.samples)
	}
}

// A batch that stops growing is sent by the ticker rather than held.
func TestStreamAudioStaleBatchFlushes(t *testing.T) {
	at := newAudioStreamTest(t, "opus", "usb", 12000, 1, 60)
	at.feed(2, 12000, 1)
	m := decodeOpusMessage(t, NewPCMv4HeaderDecoder(), at.read(time.Second))
	if m.samples != 480 {
		t.Fatalf("stale batch: %d samples, want 480", m.samples)
	}
}

// set_packet_ms back to 20 sends what is waiting, then one packet per block.
func TestStreamAudioPacketMsChangeMidStream(t *testing.T) {
	at := newAudioStreamTest(t, "opus", "usb", 12000, 1, 60)
	at.feed(2, 12000, 1)
	// Let streamAudio take both blocks before the length changes.
	deadline := time.Now().Add(time.Second)
	for len(at.session.AudioChan) > 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(10 * time.Millisecond)
	at.cell.Set(20)
	at.feed(1, 12000, 1)
	hd := NewPCMv4HeaderDecoder()
	if m := decodeOpusMessage(t, hd, at.read(2*time.Second)); m.samples != 480 {
		t.Fatalf("first packet: %d samples, want the waiting 480", m.samples)
	}
	if m := decodeOpusMessage(t, hd, at.read(2*time.Second)); m.samples != 240 {
		t.Fatalf("second packet: %d samples, want 240", m.samples)
	}
}

// PCM v4 batches the same way, the sample count in its header growing to
// match, and stays bit-exact: here on IQ, where radiod's packets are far
// shorter than 20 ms and batching saves the most.
func TestStreamAudioPCMv4Batches(t *testing.T) {
	at := newAudioStreamTest(t, "pcm-zstd", "iq", 12000, 2, 60)
	sent := at.feed(6, 12000, 2)
	dec := NewPCMv4StreamDecoder()
	var got []int16
	for i := 0; i < 2; i++ {
		h, samples, err := dec.DecodePacket(at.read(2 * time.Second))
		if err != nil {
			t.Fatalf("packet %d: %v", i, err)
		}
		if h.SampleCount != 1440 {
			t.Fatalf("packet %d: %d samples, want 1440 (60 ms of stereo at 12 kHz)", i, h.SampleCount)
		}
		got = append(got, samples...)
	}
	if len(got) != len(sent) {
		t.Fatalf("decoded %d samples, sent %d", len(got), len(sent))
	}
	for i := range sent {
		if got[i] != sent[i] {
			t.Fatalf("sample %d: got %d, sent %d", i, got[i], sent[i])
		}
	}
	at.expectNone(50 * time.Millisecond)
}

// Blocks lost between two others send what came before them at once, so that
// every packet's timestamp is its first sample's and the gap falls between
// packets, where a client can see it and fill it.
func TestStreamAudioGapFlushes(t *testing.T) {
	for _, c := range []struct {
		format string
		mode   string
		ch     int
	}{
		{"opus", "usb", 1},
		{"pcm-zstd", "iq", 2},
	} {
		t.Run(c.format, func(t *testing.T) {
			at := newAudioStreamTest(t, c.format, c.mode, 12000, c.ch, 60)
			first := at.ts
			at.feed(2, 12000, c.ch)
			at.lose(2, 12000)
			afterGap := at.ts
			at.feed(3, 12000, c.ch)
			want := []struct {
				ts      int64
				samples int // per channel
			}{{first, 480}, {afterGap, 720}}
			hd := NewPCMv4HeaderDecoder()
			dec := NewPCMv4StreamDecoder()
			for i, w := range want {
				msg := at.read(2 * time.Second)
				var ts uint64
				var n int
				if c.format == "opus" {
					m := decodeOpusMessage(t, hd, msg)
					ts, n = m.h.TimestampNanos, m.samples
				} else {
					h, _, err := dec.DecodePacket(msg)
					if err != nil {
						t.Fatalf("packet %d: %v", i, err)
					}
					ts, n = h.TimestampNanos, int(h.SampleCount)/c.ch
				}
				if ts != uint64(w.ts) || n != w.samples {
					t.Errorf("packet %d: %d samples at %d, want %d at %d", i, n, ts, w.samples, w.ts)
				}
			}
			at.expectNone(50 * time.Millisecond)
		})
	}
}
