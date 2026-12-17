package main

import (
	"fmt"
	"sync/atomic"
	"time"
)

// packet_ms: how much audio each binary message on the audio socket carries.
//
// radiod delivers a block every 20 ms, and the audio socket has always sent
// each one as its own message: fifty WebSocket writes a second per listener,
// each a syscall and a TCP segment with 40-odd bytes of headers. A client can
// ask for longer packets instead -- 40 or 60 ms -- and the server then collects
// that many milliseconds of consecutive blocks and sends them as one message.
// Measured with Opus listeners, the writes were a fifth of the server's CPU at
// 20 ms; at 60 ms there are a third as many. The cost is latency: up to 40 ms
// more, spent waiting for the packet to fill.
//
// It applies to protocol version 4, in both formats, and needs nothing new on
// the wire, which is what keeps it backwards compatible both ways:
//
//   - Opus. A 40 or 60 ms buffer encodes to one standard Opus packet holding
//     two or three 20 ms frames, its duration stated by its own TOC byte
//     (RFC 6716 section 3.1). Any Opus decoder plays it.
//   - PCM v4. The header already carries the sample count, so a longer packet
//     is simply a larger count.
//
// A client that never asks gets 20 ms, exactly as before. A client that asks a
// server predating packet_ms has the parameter ignored and gets 20 ms, so a
// client that asks must take each packet's length from the packet -- the Opus
// TOC or the PCM sample count -- and never assume it. Other values are rounded
// to a supported one rather than refused, as min_margin is clamped: a packet a
// little longer or shorter than asked for still makes a working stream.
const minPacketMs = 20

// supportedPacketMs is what packetMsFor rounds to, and what /api/description
// advertises. Opus allows 2.5-60 ms in one frame and up to 120 ms in a
// multi-frame packet; packets are built from whole 20 ms blocks, and 60 ms
// already removes two thirds of the writes, so going further buys little more
// CPU for a great deal more latency.
var supportedPacketMs = []int{20, 40, 60}

// packetMsFor rounds a requested packet length to the nearest supported one.
// Zero or less, which is also what an unparseable request turns into, means the
// default.
func packetMsFor(ms int) int {
	if ms <= 0 {
		return minPacketMs
	}
	best := supportedPacketMs[0]
	for _, s := range supportedPacketMs[1:] {
		if absInt(ms-s) < absInt(ms-best) {
			best = s
		}
	}
	return best
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

// parsePacketMs reads packet_ms from a query value; absent or unparseable is
// the default.
func parsePacketMs(v string) int {
	var ms int
	if v != "" {
		if _, err := fmt.Sscanf(v, "%d", &ms); err != nil {
			ms = 0
		}
	}
	return packetMsFor(ms)
}

// PacketMsCell holds a connection's packet length. The message loop sets it
// (set_packet_ms) while the streaming goroutine reads it per packet, so a
// change takes effect on the next block without a reconnect.
type PacketMsCell struct {
	v atomic.Int32
}

// NewPacketMsCell returns a cell holding ms, rounded to a supported length.
func NewPacketMsCell(ms int) *PacketMsCell {
	c := &PacketMsCell{}
	c.Set(ms)
	return c
}

// Set replaces the packet length, rounded to a supported one, and returns what
// was applied.
func (c *PacketMsCell) Set(ms int) int {
	applied := packetMsFor(ms)
	c.v.Store(int32(applied))
	return applied
}

// Get returns the packet length in milliseconds.
func (c *PacketMsCell) Get() int {
	if c == nil {
		return minPacketMs
	}
	return int(c.v.Load())
}

// audioBatch collects consecutive blocks of one stream until they hold a
// packet's worth, for streamAudio to encode and send as a single message.
//
// A batch is one stream in the strict sense: one format, one session, one
// sample rate and one channel count. A block that differs in any of them sends
// the batch first, short if need be. That is always valid: Opus blocks are
// whole 20 ms, so a short batch is a 20 or 40 ms packet, and a PCM v4 packet
// can hold any number of samples. Encoding it any other way would be wrong --
// Opus audio at two rates fed to one encoder is mis-framed, which plays at the
// wrong speed.
//
// It is also one run of consecutive samples. A block whose RTP timestamp is
// not the one the batch expects next -- blocks between were lost, most often
// dropped because the session's channel was full -- sends the batch first too.
// Each packet's timestamp is its first sample's, so a gap inside a packet
// would put the samples after it too early, and a client that fills gaps with
// silence (as the skimmer does, to keep FT8's and WSPR's time) could no longer
// see where it was. Between packets it can.
type audioBatch struct {
	format   string   // "opus" or "pcm"
	owner    *Session // the session the blocks came from
	pcm      []byte   // big-endian int16 samples, as radiod delivers them
	ts       int64    // capture time of the first block, ns
	rate     int
	channels int
	power    float32   // signal quality of the latest block: the header
	noise    float32   // carries the newest reading, not the oldest
	last     time.Time // when the latest block was added
	nextRTP  uint32    // RTP timestamp the next consecutive block will carry
}

// empty reports whether the batch holds nothing.
func (b *audioBatch) empty() bool { return len(b.pcm) == 0 }

// joins reports whether a block with these properties may join the batch: the
// same stream, and the block right after the batch's last.
func (b *audioBatch) joins(format string, owner *Session, rate, channels int, rtp uint32) bool {
	return b.format == format && b.owner == owner && b.rate == rate && b.channels == channels &&
		rtp == b.nextRTP
}

// add appends a block. The caller has already sent the batch if the block
// does not join it. rtp is the block's RTP timestamp, which counts frames
// (samples per channel) at the sample rate.
func (b *audioBatch) add(format string, owner *Session, pcm []byte, ts int64, rtp uint32, rate, channels int, power, noise float32, now time.Time) {
	if b.empty() {
		b.format, b.owner, b.ts, b.rate, b.channels = format, owner, ts, rate, channels
	}
	b.pcm = append(b.pcm, pcm...)
	b.power, b.noise, b.last = power, noise, now
	ch := channels
	if ch <= 0 {
		ch = 1
	}
	b.nextRTP = rtp + uint32(len(pcm)/(2*ch))
}

// full reports whether the batch holds at least ms milliseconds of samples.
func (b *audioBatch) full(ms int) bool {
	return len(b.pcm) >= packetBytes(b.rate, b.channels, ms)
}

// reset empties the batch, keeping its buffer for the next one.
func (b *audioBatch) reset() {
	b.pcm = b.pcm[:0]
	b.owner = nil
}

// packetBytes is how many bytes of int16 samples ms milliseconds hold.
func packetBytes(rate, channels, ms int) int {
	if channels <= 0 {
		channels = 1
	}
	return rate * channels * 2 * ms / 1000
}
