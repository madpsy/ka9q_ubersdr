package main

import (
	"encoding/binary"
	"math"
	"testing"

	opus "gopkg.in/hraban/opus.v2"
)

func TestOpusMaxBandwidthFor(t *testing.T) {
	for _, c := range []struct {
		mode      string
		low, high int
		want      opus.Bandwidth
	}{
		{"usb", 50, 2700, opus.Narrowband},
		{"lsb", -2700, -50, opus.Narrowband},
		{"usb", 50, 3600, opus.Narrowband},
		{"usb", 50, 3700, opus.Fullband}, // widened past the cap: lifted
		{"lsb", -4500, -50, opus.Fullband},
		{"cwu", 300, 900, opus.Narrowband},
		{"cwl", -900, -300, opus.Narrowband},
		{"am", -5000, 5000, opus.Fullband},
		{"am", -3000, 3000, opus.Fullband}, // AM never capped, however narrow
		{"sam", -2500, 2500, opus.Fullband},
		{"fm", -8000, 8000, opus.Fullband},
		{"nfm", -2000, 2000, opus.Fullband}, // FM audio is not bounded by the filter
	} {
		if got := opusMaxBandwidthFor(c.mode, c.low, c.high); got != c.want {
			t.Errorf("%s %d..%d: got %v, want %v", c.mode, c.low, c.high, got, c.want)
		}
	}
}

// decodedSNR encodes pcm (12 kHz mono) as the listener path does, decodes it
// again, and returns the SNR of the result against the original in dB, after
// aligning for the codec's delay; and the TOC configuration of the last packet.
func decodedSNR(t *testing.T, pcm []int16, maxBW opus.Bandwidth) (float64, byte) {
	t.Helper()
	enc, err := NewOpusEncoderForClient(12000, 48000, defaultOpusComplexity)
	if err != nil {
		t.Fatal(err)
	}
	if maxBW != 0 {
		enc.SetMaxBandwidth(maxBW)
	}
	dec, err := opus.NewDecoder(12000, 1)
	if err != nil {
		t.Fatal(err)
	}
	const frame = 240
	block := make([]byte, frame*2)
	out := make([]int16, 0, len(pcm))
	buf := make([]int16, 5760)
	var cfg byte
	for off := 0; off+frame <= len(pcm); off += frame {
		for i := 0; i < frame; i++ {
			binary.BigEndian.PutUint16(block[i*2:], uint16(pcm[off+i]))
		}
		pkt, err := enc.EncodeBinary(block)
		if err != nil {
			t.Fatal(err)
		}
		cfg = pkt[0] >> 3
		n, err := dec.Decode(pkt, buf)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, buf[:n]...)
	}
	// The codec delays the audio by a fixed few milliseconds; find it by
	// trying each lag and keeping the one that matches best.
	best := math.Inf(-1)
	for lag := 0; lag < 200; lag++ {
		var sig, noise float64
		for i := 1000; i+lag < len(out) && i < len(pcm); i++ {
			x := float64(pcm[i])
			e := x - float64(out[i+lag])
			sig += x * x
			noise += e * e
		}
		if noise > 0 {
			best = math.Max(best, 10*math.Log10(sig/noise))
		}
	}
	return best, cfg
}

// The narrowband cap must not cost the audio anything: on real SSB and CW
// captures the decoded result is as faithful capped as it is uncapped, and the
// packets say narrowband, which is what makes the saving real.
func TestOpusBandwidthCapKeepsQuality(t *testing.T) {
	for _, name := range []string{"usb-ft8-14074.bin", "lsb-voice-7150.bin", "cw-14025.bin"} {
		var pcm []int16
		for _, pkt := range rawOpusTestPCM(t, name) {
			for i := 0; i+1 < len(pkt); i += 2 {
				pcm = append(pcm, int16(binary.BigEndian.Uint16(pkt[i:])))
			}
		}
		if len(pcm) > 12000*20 {
			pcm = pcm[:12000*20]
		}
		full, fullCfg := decodedSNR(t, pcm, 0)
		capped, capCfg := decodedSNR(t, pcm, opus.Narrowband)
		t.Logf("%s: SNR %.2f dB uncapped (TOC config %d), %.2f dB capped (config %d)", name, full, fullCfg, capped, capCfg)
		if capCfg < 16 || capCfg > 19 {
			t.Errorf("%s: capped packets carry configuration %d, not CELT narrowband (16-19)", name, capCfg)
		}
		if capped < full-0.5 {
			t.Errorf("%s: capped SNR %.2f dB is more than 0.5 dB below uncapped %.2f", name, capped, full)
		}
	}
}
