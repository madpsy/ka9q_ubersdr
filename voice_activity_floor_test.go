package main

// The voice-activity noise floor's selection against the sort it replaced,
// and the band-like frames the voice-activity tests are built from.

import (
	"math"
	"math/rand"
	"slices"
	"sort"
	"testing"
	"time"
)

// TestSelectFloat32MatchesSort checks the selection against a sort at every
// index of small arrays, which is where partitioning goes wrong if it does.
func TestSelectFloat32MatchesSort(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	for trial := 0; trial < 3000; trial++ {
		n := 1 + rng.Intn(40)
		src := make([]float32, n)
		levels := 1 + rng.Intn(6) // few levels, many ties
		for i := range src {
			if trial%2 == 0 {
				src[i] = float32(rng.Intn(levels))
			} else {
				src[i] = float32(rng.NormFloat64())
			}
		}
		want := append([]float32(nil), src...)
		slices.Sort(want)
		for k := 0; k < n; k++ {
			s := append([]float32(nil), src...)
			if got := selectFloat32(s, k); got != want[k] {
				t.Fatalf("trial %d n=%d k=%d: got %v want %v (input %v)", trial, n, k, got, want[k], src)
			}
		}
	}
}

// bandFrame is one FFT frame of a band: a sloping noise floor, plus whatever
// the caller adds on top.
func bandFrame(rng *rand.Rand, bins int) []float32 {
	f := make([]float32, bins)
	for i := range f {
		f[i] = float32(-112 + 6*float64(i)/float64(bins) + rng.NormFloat64()*2)
	}
	return f
}

// refEstimateNoiseFloor is the floor as it was computed before selection
// replaced the sort: the 10th percentile of a sorted copy. Do not "fix" it.
func refEstimateNoiseFloor(data []float32) float32 {
	sorted := make([]float32, len(data))
	copy(sorted, data)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i] < sorted[j]
	})
	if len(sorted) == 0 {
		return 0
	}
	idx := len(sorted) * 10 / 100
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return sorted[idx]
}

// TestNoiseFloorMatchesReference: the same floor, to the bit, over band-like
// frames and over the shapes that stress a selection -- every value equal,
// already sorted either way, a handful of levels, the no-data sentinel, and
// NaNs, which keep the old sort.
func TestNoiseFloorMatchesReference(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	for trial := 0; trial < 4000; trial++ {
		n := rng.Intn(3000)
		var d []float32
		switch trial % 8 {
		case 0, 1, 2:
			d = bandFrame(rng, n)
		case 3:
			d = make([]float32, n)
			for i := range d {
				d[i] = -100
			}
		case 4:
			d = bandFrame(rng, n)
			slices.Sort(d)
		case 5:
			d = bandFrame(rng, n)
			sort.Slice(d, func(i, j int) bool { return d[i] > d[j] })
		case 6:
			d = make([]float32, n)
			for i := range d {
				d[i] = float32(-120 + 0.5*float64(rng.Intn(8)))
				if rng.Intn(20) == 0 {
					d[i] = float32(math.Inf(-1))
				}
			}
		case 7:
			d = bandFrame(rng, n)
			for i := range d {
				if rng.Intn(100) == 0 {
					d[i] = float32(math.NaN())
				}
			}
		}
		want := refEstimateNoiseFloor(d)
		got := estimateNoiseFloor(d)
		if math.Float32bits(got) != math.Float32bits(want) {
			t.Fatalf("trial %d (shape %d, %d bins): floor %v, reference %v", trial, trial%8, n, got, want)
		}
	}
}

// voiceBuffer builds five seconds of a 20 m-like band at ten frames a second:
// SSB voice signals with formant ripple and syllabic level changes, a steady
// carrier, an FT8-like block of narrow tones and a flat wideband hump --
// signals the detector should report and signals it should reject.
func voiceBuffer(rng *rand.Rand, bins int, now time.Time) *FFTBuffer {
	const binWidth = 200.0
	buf := NewFFTBuffer("20m", 14000000, 14000000+uint64(bins)*binWidth, binWidth, 10*time.Second)
	voices := []int{bins / 8, bins / 3, bins / 2, 3 * bins / 4}
	for f := 0; f < 50; f++ {
		d := bandFrame(rng, bins)
		for _, v := range voices {
			level := []float32{0, 10, 18, 24, 14}[rng.Intn(5)] // syllables and pauses
			if level == 0 {
				continue
			}
			for b := 0; b < 14; b++ {
				ramp := float32(1)
				if b < 2 {
					ramp = 0.5
				}
				d[v+b] += ramp*level + float32(4*math.Sin(float64(b)*1.3)) + float32(rng.NormFloat64())
			}
		}
		d[bins/4] += 40 // carrier
		for b := 0; b < 10; b += 3 {
			d[5*bins/8+b] += 20 // narrow digital tones
		}
		for b := 0; b < 12; b++ {
			d[7*bins/8+b] += 12 // flat hump
		}
		buf.AddSample(now.Add(time.Duration(f-49)*100*time.Millisecond), d)
	}
	return buf
}

// BenchmarkVoiceActivityScan is one band's scan as the MQTT publisher runs it
// every second for every band: five seconds of frames, 1750 bins (20 m at
// 200 Hz).
func BenchmarkVoiceActivityScan(b *testing.B) {
	buf := voiceBuffer(rand.New(rand.NewSource(5)), 1750, time.Now().Add(time.Hour))
	params := DefaultDetectionParams()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		detectVoiceActivityMultiFrame(buf, params, 2*time.Hour)
	}
}

func BenchmarkNoiseFloor(b *testing.B) {
	d := bandFrame(rand.New(rand.NewSource(6)), 1750)
	for i := 0; i < b.N; i++ {
		estimateNoiseFloor(d)
	}
}

// BenchmarkVoiceFloor is the floor of one band's scan: 12 s of frames at ten
// a second, 1750 bins.
func BenchmarkVoiceFloor(b *testing.B) {
	rng := rand.New(rand.NewSource(6))
	hist := make([][]float32, 120)
	for t := range hist {
		d := bandFrame(rng, 1750)
		hist[t] = make([]float32, len(d))
		for i, v := range d {
			hist[t][i] = dbToLin(v)
		}
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		voiceFloor(hist, 200)
	}
}
