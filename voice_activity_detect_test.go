package main

// Voice-activity detection against synthetic SSB whose dial frequency is
// known: where the dial is put, which sideband is reported, the noise floor
// following the band's shape, a pause in the newest frame, min_snr, and the
// cache holding one entry per station.

import (
	"math"
	"math/rand"
	"reflect"
	"sort"
	"testing"
	"time"
)

// ssbSpectrum is the power (linear) one SSB voice signal adds to each bin of
// a band, as the receiver's FFT sees it: audio from lowCut to 2.8 kHz, loudest
// in its low audio and falling 12 dB towards the top, with formant ripple,
// stopping dead at the carrier. Each bin collects the audio inside it, plus a
// quarter (-6 dB) of what lies in the bins either side, the spill a windowed
// FFT has. levelDB is the loudest audio's level.
func ssbSpectrum(bins int, start uint64, binWidth float64, dial uint64, lsb bool, levelDB float64, lowCut float64) []float64 {
	out := make([]float64, bins)
	const step = 10.0 // Hz of audio per slice
	for a := lowCut; a < 2800; a += step {
		db := levelDB - 12*(a-lowCut)/(2800-lowCut) + 3*math.Sin(a/180)
		p := math.Pow(10, db/10) * step / binWidth
		f := float64(dial) + a + step/2
		if lsb {
			f = float64(dial) - a - step/2
		}
		x := (f - float64(start)) / binWidth // fractional bin, bin centres on integers
		k := int(math.Round(x))
		for d, w := range map[int]float64{-1: 0.25, 0: 1, 1: 0.25} {
			if j := k + d; j >= 0 && j < bins {
				out[j] += p * w
			}
		}
	}
	return out
}

// ssbSignal is one voice signal of a synthetic band.
type ssbSignal struct {
	dial    uint64
	lsb     bool
	levelDB float64 // loudest audio, above the floor at that point
	lowCut  float64
	// present reports whether the operator is talking in frame f.
	present func(f int) bool
}

// ssbBand builds five seconds of a band at ten frames a second: a noise floor
// floorAt(bin) dB with 2 dB of scatter, and the signals on top, each changing
// level from frame to frame the way speech does: syllables some dB apart and
// the gaps between words, 20 dB down.
func ssbBand(rng *rand.Rand, band string, start uint64, bins int, floorAt func(int) float64, signals []ssbSignal, now time.Time) *FFTBuffer {
	const binWidth = 200.0
	buf := NewFFTBuffer(band, start, start+uint64(bins)*binWidth, binWidth, 10*time.Second)
	shapes := make([][]float64, len(signals))
	for i, s := range signals {
		centre := int((float64(s.dial) - float64(start)) / binWidth)
		shapes[i] = ssbSpectrum(bins, start, binWidth, s.dial, s.lsb, s.levelDB+floorAt(centre), s.lowCut)
	}
	for f := 0; f < 50; f++ {
		power := make([]float64, bins)
		for i := range power {
			power[i] = math.Pow(10, (floorAt(i)+rng.NormFloat64()*2)/10)
		}
		for i, s := range signals {
			if s.present != nil && !s.present(f) {
				continue
			}
			syllable := []float64{-20, -10, -6, -3, 0, -2, -5}[rng.Intn(7)]
			g := math.Pow(10, syllable/10)
			for j, p := range shapes[i] {
				power[j] += p * g
			}
		}
		d := make([]float32, bins)
		for i, p := range power {
			d[i] = float32(10 * math.Log10(p))
		}
		buf.AddSample(now.Add(time.Duration(f-49)*100*time.Millisecond), d)
	}
	return buf
}

func flatFloor(int) float64 { return -115 }

// scan runs the detector over a buffer whose frames end at now.
// detectorParams are the defaults without the minimum SNR, which the caches
// apply to the best of a station's looks: what one scan finds.
func detectorParams() DetectionParams {
	p := DefaultDetectionParams()
	p.MinSNR = 0
	return p
}

func scan(buf *FFTBuffer, params DetectionParams) []VoiceActivity {
	return detectVoiceActivityMultiFrame(buf, params, 5*time.Second)
}

// TestVoiceDialFrequency: the reported dial is the carrier, on whole and half
// kHz, either sideband, for transmitters with different audio low cuts.
func TestVoiceDialFrequency(t *testing.T) {
	cases := []struct {
		name   string
		band   string
		start  uint64
		bins   int
		dial   uint64
		lsb    bool
		lowCut float64
		mode   string
	}{
		{"80m whole kHz", "80m", 3500000, 2500, 3722000, true, 150, "LSB"},
		{"80m half kHz", "80m", 3500000, 2500, 3701500, true, 150, "LSB"},
		{"80m wide low cut", "80m", 3500000, 2500, 3757000, true, 300, "LSB"},
		{"40m", "40m", 7000000, 1000, 7136000, true, 100, "LSB"},
		{"20m whole kHz", "20m", 14000000, 1750, 14205000, false, 150, "USB"},
		{"20m half kHz", "20m", 14000000, 1750, 14287500, false, 200, "USB"},
		// 60 m is USB by convention, though it is below 10 MHz.
		{"60m", "60m", 5250000, 1000, 5363000, false, 150, "USB"},
	}
	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rng := rand.New(rand.NewSource(int64(100 + i)))
			buf := ssbBand(rng, c.band, c.start, c.bins, flatFloor,
				[]ssbSignal{{dial: c.dial, lsb: c.lsb, levelDB: 25, lowCut: c.lowCut}}, time.Now().Add(time.Hour))
			got := scan(buf, detectorParams())
			if len(got) != 1 {
				t.Fatalf("%d activities, want 1: %+v", len(got), got)
			}
			if got[0].EstimatedDialFreq != c.dial || got[0].Mode != c.mode {
				t.Fatalf("dial %d %s, want %d %s (block %d-%d)", got[0].EstimatedDialFreq, got[0].Mode,
					c.dial, c.mode, got[0].StartFreq, got[0].EndFreq)
			}
		})
	}
}

// TestSSBModeFor: LSB below 10 MHz and USB above, except 60 m.
func TestSSBModeFor(t *testing.T) {
	for freq, want := range map[uint64]string{
		1850000: "LSB", 3700000: "LSB", 5260000: "USB", 5363000: "USB", 5403500: "USB",
		7150000: "LSB", 14200000: "USB", 28400000: "USB", 50150000: "USB",
	} {
		if got := ssbModeFor(freq); got != want {
			t.Errorf("ssbModeFor(%d) = %s, want %s", freq, got, want)
		}
	}
}

// TestSmartRoundTo500Hz: whole kHz within 250 Hz, x.500 within 150 Hz, the
// rounding interval otherwise -- every branch reachable.
func TestSmartRoundTo500Hz(t *testing.T) {
	for in, want := range map[uint64]uint64{
		14200000: 14200000,
		14200280: 14200000,
		14199720: 14200000,
		14200281: 14200500,
		14200300: 14200500,
		14200500: 14200500,
		14200719: 14200500,
		14200720: 14201000,
		3721250:  3721000,
		3721400:  3721500,
		3721600:  3721500,
		3721800:  3722000,
	} {
		if got := smartRoundTo500Hz(in, 100); got != want {
			t.Errorf("smartRoundTo500Hz(%d) = %d, want %d", in, got, want)
		}
	}
}

// bufferFloor is voiceFloor over all of a buffer's frames.
func bufferFloor(buf *FFTBuffer) []float32 {
	var hist [][]float32
	for _, smp := range buf.Samples {
		lin := make([]float32, len(smp.Data))
		for i, v := range smp.Data {
			lin[i] = dbToLin(v)
		}
		hist = append(hist, lin)
	}
	return voiceFloor(hist, buf.BinWidth)
}

// TestVoiceFloorFollowsSlope: on a band whose floor rises 25 dB from one end
// to the other, the floor stays within 1.5 dB of the noise's mean power
// everywhere, stations or not.
func TestVoiceFloorFollowsSlope(t *testing.T) {
	rng := rand.New(rand.NewSource(8))
	const bins = 2500
	slope := func(i int) float64 { return -120 + 25*float64(i)/bins }
	buf := ssbBand(rng, "80m", 3500000, bins, slope, []ssbSignal{
		{dial: 3600000, lsb: true, levelDB: 25, lowCut: 150},
		{dial: 3610000, lsb: true, levelDB: 25, lowCut: 150},
		{dial: 3900000, lsb: true, levelDB: 25, lowCut: 150},
	}, time.Now())
	floor := bufferFloor(buf)
	// 2 dB of Gaussian scatter in dB puts the mean power 0.46 dB over the
	// mean of the dB values.
	for i := 0; i < bins; i += 25 {
		if diff := float64(floor[i]) - (slope(i) + 0.46); math.Abs(diff) > 1.5 {
			t.Fatalf("bin %d: floor %.1f dB, noise %.1f dB", i, floor[i], slope(i)+0.46)
		}
	}
}

// TestVoiceFloorIgnoresBusyChannels: a stretch packed with stations, side by
// side, and a steady carrier do not lift the floor under them.
func TestVoiceFloorIgnoresBusyChannels(t *testing.T) {
	rng := rand.New(rand.NewSource(18))
	var sigs []ssbSignal
	for i, d := 0, uint64(7100000); d <= 7130000; i, d = i+1, d+3000 {
		// Each takes a breath at its own moment, as operators do.
		off := 7 * i
		sigs = append(sigs, ssbSignal{dial: d, lsb: true, levelDB: 20, lowCut: 150,
			present: func(f int) bool { return (f+off)%25 < 15 }})
	}
	buf := ssbBand(rng, "40m", 7000000, 1000, flatFloor, sigs, time.Now())
	for _, smp := range buf.Samples {
		smp.Data[800] += 40
	}
	floor := bufferFloor(buf)
	for i := 0; i < 1000; i += 5 {
		if diff := float64(floor[i]) - (flatFloor(i) + 0.46); math.Abs(diff) > 2 {
			t.Fatalf("bin %d (%d kHz): floor %.1f dB, noise %.1f dB", i, 7000+i/5, floor[i], flatFloor(i)+0.46)
		}
	}
}

// TestVoiceFindsWeakStation: a station whose loudest audio is only 8 dB over
// the noise is found, on its dial.
func TestVoiceFindsWeakStation(t *testing.T) {
	rng := rand.New(rand.NewSource(19))
	buf := ssbBand(rng, "80m", 3500000, 2500, flatFloor, []ssbSignal{
		{dial: 3765000, lsb: true, levelDB: 8, lowCut: 150},
	}, time.Now().Add(time.Hour))
	got := scan(buf, detectorParams())
	if len(got) != 1 || absDiffUint64(got[0].EstimatedDialFreq, 3765000) > 200 || got[0].Mode != "LSB" {
		t.Fatalf("activities %+v, want the weak station on 3765 kHz LSB", got)
	}
}

// TestVoiceSidebandFromTilt: an LSB station on 20 m, against the band's
// convention, is reported LSB: voice is loudest at its carrier, and that
// edge says which sideband it is.
func TestVoiceSidebandFromTilt(t *testing.T) {
	rng := rand.New(rand.NewSource(20))
	buf := ssbBand(rng, "20m", 14000000, 1750, flatFloor, []ssbSignal{
		{dial: 14230000, lsb: true, levelDB: 25, lowCut: 150},
		{dial: 14260000, lsb: false, levelDB: 25, lowCut: 150},
	}, time.Now().Add(time.Hour))
	got := scan(buf, detectorParams())
	if len(got) != 2 || got[0].Mode != "LSB" || got[1].Mode != "USB" ||
		got[0].EstimatedDialFreq != 14230000 || got[1].EstimatedDialFreq != 14260000 {
		t.Fatalf("activities %+v, want 14230 LSB and 14260 USB", got)
	}
}

// TestVoiceAMStation: a carrier between two sidebands that move like voice is
// an AM station, reported on its carrier, and its sidebands are not reported
// as SSB voice.
func TestVoiceAMStation(t *testing.T) {
	rng := rand.New(rand.NewSource(21))
	const carrier = 3885000
	buf := ssbBand(rng, "80m", 3500000, 2500, flatFloor, nil, time.Now().Add(time.Hour))
	k := int((carrier - 3500000) / 200)
	for _, smp := range buf.Samples {
		g := []float64{-8, -4, 0, -2, -6}[rng.Intn(5)]
		for d := -12; d <= 12; d++ {
			if d == 0 {
				smp.Data[k] = float32(10 * math.Log10(math.Pow(10, float64(smp.Data[k])/10)+math.Pow(10, (flatFloor(k)+35)/10)))
				continue
			}
			lvl := flatFloor(k) + 18 + g - 8*math.Abs(float64(d))/12
			smp.Data[k+d] = float32(10 * math.Log10(math.Pow(10, float64(smp.Data[k+d])/10)+math.Pow(10, lvl/10)))
		}
	}
	got := scan(buf, detectorParams())
	if len(got) != 1 || got[0].Mode != "AM" || got[0].EstimatedDialFreq != carrier {
		t.Fatalf("activities %+v, want one AM station on %d", got, carrier)
	}
}

// TestVoiceAMStationFading: an AM station whose carrier fades by 10 dB and
// more from frame to frame, as skywave makes it, is still AM.
func TestVoiceAMStationFading(t *testing.T) {
	rng := rand.New(rand.NewSource(23))
	const carrier = 3955000
	buf := ssbBand(rng, "80m", 3500000, 2500, flatFloor, nil, time.Now().Add(time.Hour))
	k := int((carrier - 3500000) / 200)
	add := func(d []float32, i int, lvl float64) {
		d[i] = float32(10 * math.Log10(math.Pow(10, float64(d[i])/10)+math.Pow(10, lvl/10)))
	}
	for f, smp := range buf.Samples {
		fade := -6 + 6*math.Sin(float64(f)/3) // 12 dB of slow fading
		g := []float64{-8, -4, 0, -2, -6}[rng.Intn(5)]
		add(smp.Data, k, flatFloor(k)+38+fade)
		for _, d := range []int{-1, 1} { // the Hann bin's leakage
			add(smp.Data, k+d, flatFloor(k)+32+fade)
		}
		for d := -12; d <= 12; d++ {
			if d >= -1 && d <= 1 {
				continue
			}
			add(smp.Data, k+d, flatFloor(k)+20+fade+g-8*math.Abs(float64(d))/12)
		}
	}
	got := scan(buf, detectorParams())
	if len(got) != 1 || got[0].Mode != "AM" || got[0].EstimatedDialFreq != carrier {
		t.Fatalf("activities %+v, want one AM station on %d", got, carrier)
	}
}

// TestVoiceRejectsDataModes: an FT8-like block of steady tones, an RTTY
// pair, and a flat block of OFDM carriers, all strong and voice-wide or
// near it, are not voice.
func TestVoiceRejectsDataModes(t *testing.T) {
	rng := rand.New(rand.NewSource(22))
	buf := ssbBand(rng, "20m", 14000000, 1750, flatFloor, nil, time.Now().Add(time.Hour))
	for f, smp := range buf.Samples {
		for _, b := range []int{370, 372, 375, 377, 379, 382} { // FT8 crowd (14074)
			smp.Data[b] += 22
		}
		smp.Data[400+(f%2)] += 25 // RTTY: mark and space alternating
		smp.Data[402-(f%2)] += 25
		for b := 600; b < 612; b++ { // OFDM: flat, steady, 2.4 kHz
			smp.Data[b] += 15 + float32(rng.NormFloat64()*0.5)
		}
	}
	if got := scan(buf, detectorParams()); len(got) != 0 {
		t.Fatalf("data signals reported as voice: %+v", got)
	}
}

// TestVoiceOnSlopedBand: on a band whose floor rises 25 dB from end to end,
// a station at each end is found. Against one floor for the whole band the
// noisy end stands above threshold all over, so its station disappears into a
// block far wider than any SSB signal.
func TestVoiceOnSlopedBand(t *testing.T) {
	rng := rand.New(rand.NewSource(9))
	const bins = 2500
	slope := func(i int) float64 { return -120 + 25*float64(i)/bins }
	buf := ssbBand(rng, "80m", 3500000, bins, slope, []ssbSignal{
		{dial: 3560000, lsb: true, levelDB: 20, lowCut: 150},
		{dial: 3940000, lsb: true, levelDB: 20, lowCut: 150},
	}, time.Now().Add(time.Hour))
	got := scan(buf, detectorParams())
	sort.Slice(got, func(i, j int) bool { return got[i].EstimatedDialFreq < got[j].EstimatedDialFreq })
	if len(got) != 2 || got[0].EstimatedDialFreq != 3560000 || got[1].EstimatedDialFreq != 3940000 {
		t.Fatalf("activities %+v, want the stations on 3560 and 3940 kHz", got)
	}
}

// TestVoiceSurvivesPauseInNewestFrame: a station that stopped talking for the
// last second and a half of the window -- so the newest frame holds only
// noise where it was -- is still reported, on the right dial.
func TestVoiceSurvivesPauseInNewestFrame(t *testing.T) {
	rng := rand.New(rand.NewSource(10))
	buf := ssbBand(rng, "40m", 7000000, 1000, flatFloor, []ssbSignal{
		{dial: 7150000, lsb: true, levelDB: 25, lowCut: 150, present: func(f int) bool { return f < 35 }},
	}, time.Now().Add(time.Hour))
	got := scan(buf, detectorParams())
	if len(got) != 1 || got[0].EstimatedDialFreq != 7150000 {
		t.Fatalf("activities %+v, want the station on 7150 kHz", got)
	}
}

// TestVoiceIgnoresSteadyCarrier: a carrier and a flat wideband hump are not
// voice, and a station beside them still is.
func TestVoiceIgnoresSteadyCarrier(t *testing.T) {
	rng := rand.New(rand.NewSource(11))
	buf := ssbBand(rng, "20m", 14000000, 1750, flatFloor, []ssbSignal{
		{dial: 14250000, lsb: false, levelDB: 25, lowCut: 150},
	}, time.Now().Add(time.Hour))
	for _, s := range buf.Samples {
		s.Data[500] += 40 // carrier
		for b := 0; b < 14; b++ {
			s.Data[1000+b] += 12 // flat hump
		}
	}
	got := scan(buf, detectorParams())
	if len(got) != 1 || got[0].EstimatedDialFreq != 14250000 {
		t.Fatalf("activities %+v, want just the station on 14250 kHz", got)
	}
}

// TestVoiceMinSNR: min_snr gates detection, and the request-side filter
// applies it to cached results as well.
func TestVoiceMinSNR(t *testing.T) {
	rng := rand.New(rand.NewSource(12))
	buf := ssbBand(rng, "20m", 14000000, 1750, flatFloor, []ssbSignal{
		{dial: 14205000, lsb: false, levelDB: 25, lowCut: 150},
	}, time.Now().Add(time.Hour))
	params := DefaultDetectionParams()
	got := scan(buf, params)
	if len(got) != 1 {
		t.Fatalf("%d activities at the default min_snr, want 1", len(got))
	}
	snr := got[0].SNR

	params.MinSNR = snr + 1
	if again := scan(buf, params); len(again) != 0 {
		t.Fatalf("min_snr %.1f above the signal's %.1f dB still reported %+v", params.MinSNR, snr, again)
	}
	if kept := filterActivitiesByThresholds(got, params); len(kept) != 0 {
		t.Fatalf("filterActivitiesByThresholds kept %+v at min_snr %.1f", kept, params.MinSNR)
	}
	params.MinSNR = snr - 1
	if kept := filterActivitiesByThresholds(got, params); len(kept) != 1 {
		t.Fatalf("filterActivitiesByThresholds dropped the signal at min_snr %.1f", params.MinSNR)
	}
}

// TestVoiceDetectionIsDeterministic: the same frames give the same result
// every time; region tracking no longer depends on map iteration order.
func TestVoiceDetectionIsDeterministic(t *testing.T) {
	rng := rand.New(rand.NewSource(13))
	buf := voiceBuffer(rng, 1750, time.Now().Add(time.Hour))
	first := scan(buf, detectorParams())
	if len(first) == 0 {
		t.Fatal("nothing detected; the comparison proves nothing")
	}
	for i := 0; i < 20; i++ {
		if again := scan(buf, detectorParams()); !reflect.DeepEqual(again, first) {
			t.Fatalf("run %d differs:\n got %+v\nwant %+v", i, again, first)
		}
	}
}

// TestVoiceCacheOneEntryPerStation: a station whose estimate moves between
// scans stays one entry, reported at the median of its recent estimates, with
// its best recent confidence and best SNR; a station 3 kHz away is a second
// entry.
func TestVoiceCacheOneEntryPerStation(t *testing.T) {
	vac := &VoiceActivityCache{cache: make(map[string]map[uint64]*CachedVoiceActivity)}
	act := func(dial uint64, conf, snr float32) VoiceActivity {
		return VoiceActivity{EstimatedDialFreq: dial, Mode: "LSB", Confidence: conf, SNR: snr}
	}
	var got []VoiceActivity
	// Six scans, five seconds apart: the first drops out of the five
	// remembered.
	t0 := time.Now()
	for i, dial := range []uint64{3722000, 3722000, 3723000, 3722000, 3721500, 3722000} {
		conf := 0.95 - float32(i)*0.05 // 0.95 then 0.90 ... 0.70
		got = vac.mergeWithCacheAt("80m", []VoiceActivity{act(dial, conf, float32(15-i)), act(3725500, 0.8, 20)},
			t0.Add(time.Duration(i)*5*time.Second))
	}
	if len(got) != 2 {
		t.Fatalf("%d entries, want 2: %+v", len(got), got)
	}
	if got[0].EstimatedDialFreq != 3722000 || got[1].EstimatedDialFreq != 3725500 {
		t.Fatalf("dials %d and %d, want 3722000 and 3725500", got[0].EstimatedDialFreq, got[1].EstimatedDialFreq)
	}
	if math.Abs(float64(got[0].Confidence)-0.90) > 1e-6 {
		t.Fatalf("confidence %.2f, want 0.90, the best of the last five scans", got[0].Confidence)
	}
	if got[0].SNR != 15 {
		t.Fatalf("SNR %.1f, want 15, the best of its looks", got[0].SNR)
	}
}

// TestVoiceCacheServesEachCallersThresholds: a station detected only below
// the default confidence is confirmed for a caller asking for less, and never
// reaches -- nor confirms, nor moves -- what callers on the defaults see.
func TestVoiceCacheServesEachCallersThresholds(t *testing.T) {
	const band = "test-thresholds"
	defaults := DefaultDetectionParams()
	loose := defaults
	loose.MinConfidence = 0.3
	act := func(dial uint64, conf float32) VoiceActivity {
		return VoiceActivity{EstimatedDialFreq: dial, Mode: "USB", Confidence: conf, SNR: 15}
	}

	// Five scans with a strong station on 14205 and a weak one on 14230, then
	// two in which the 14205 station is weak and estimated 1 kHz higher; five
	// seconds apart.
	t0 := time.Now()
	at := func(i int) time.Time { return t0.Add(time.Duration(i) * 5 * time.Second) }
	for i := 0; i < 5; i++ {
		cacheVoiceActivityAt(band, []VoiceActivity{act(14205000, 0.9), act(14230000, 0.5)}, defaults, at(i))
	}
	for i := 5; i < 7; i++ {
		cacheVoiceActivityAt(band, []VoiceActivity{act(14206000, 0.4)}, defaults, at(i))
	}

	got := filterActivitiesByThresholds(cacheVoiceActivityAt(band, nil, defaults, at(7)), defaults)
	if len(got) != 1 || got[0].EstimatedDialFreq != 14205000 {
		t.Fatalf("on the defaults: %+v, want just the station on 14205 kHz, unmoved", got)
	}
	got = filterActivitiesByThresholds(cacheVoiceActivityAt(band, nil, loose, at(7)), loose)
	if len(got) != 2 || got[0].EstimatedDialFreq > 14206000 || got[1].EstimatedDialFreq != 14230000 {
		t.Fatalf("at min_confidence 0.3: %+v, want both stations", got)
	}
}

// TestVoiceCustomDetectionKeepsOutOfSharedCache: a request that changes how
// signals are found gets its own detection, and the shared cache, which the
// SSE stream and MQTT read, never sees it.
func TestVoiceCustomDetectionKeepsOutOfSharedCache(t *testing.T) {
	const band = "test-custom"
	rng := rand.New(rand.NewSource(15))
	buf := ssbBand(rng, band, 14000000, 1750, flatFloor, []ssbSignal{
		{dial: 14205000, lsb: false, levelDB: 25, lowCut: 150},
	}, time.Now().Add(time.Hour))
	custom := DefaultDetectionParams()
	custom.ThresholdDB = 6
	got := voiceActivityForBand(buf, band, custom)
	if len(got) != 1 || got[0].EstimatedDialFreq != 14205000 {
		t.Fatalf("custom detection reported %+v, want the station on 14205 kHz", got)
	}
	voiceActivityCache.mu.RLock()
	n := len(voiceActivityCache.cache[band])
	voiceActivityCache.mu.RUnlock()
	if n != 0 {
		t.Fatalf("custom detection left %d entries in the shared cache", n)
	}

	// min_confidence and min_snr alone do not make a detection custom.
	reporting := DefaultDetectionParams()
	reporting.MinConfidence, reporting.MinSNR = 0.3, 3
	if !sameDetection(reporting, DefaultDetectionParams()) || sameDetection(custom, DefaultDetectionParams()) {
		t.Fatal("sameDetection: only threshold_db, the bandwidths and the rounding should make a detection custom")
	}
}

// TestVoiceCacheConfirmsFromSeparateAudio: an entry is confirmed only once
// heard in voiceConfirmLooks separate looks over voiceConfirmSpan -- scans of
// much the same frames a moment apart count once -- and its best look reached
// the cache's minimum SNR; it is then held for voiceHoldAfter without a
// detection. A band is scanned at most once a voiceScanInterval, the callers
// in between reading the caches.
func TestVoiceCacheConfirmsFromSeparateAudio(t *testing.T) {
	vac := &VoiceActivityCache{cache: make(map[string]map[uint64]*CachedVoiceActivity), minSNR: 12}
	act := func(dial uint64, snr float32) []VoiceActivity {
		return []VoiceActivity{{EstimatedDialFreq: dial, StartFreq: dial - 2700, EndFreq: dial - 300, Mode: "LSB", Confidence: 0.9, SNR: snr}}
	}
	t0 := time.Now()
	var got []VoiceActivity
	// Scanned every second: the looks are 4 s apart (0, 4, 8, 12, 16 s), so
	// the fourth comes 12 s in, and the span reaches voiceConfirmSpan with
	// the fifth.
	confirmAt := 16 * time.Second
	for i := 0; i < 16; i++ {
		if got = vac.mergeWithCacheAt("40m", act(7150000, 15), t0.Add(time.Duration(i)*time.Second)); len(got) != 0 {
			t.Fatalf("confirmed %d s after the first detection: %+v", i, got)
		}
	}
	if got = vac.mergeWithCacheAt("40m", act(7150000, 15), t0.Add(confirmAt)); len(got) != 1 {
		t.Fatalf("not confirmed after %v of looks", confirmAt)
	}
	// Held, whatever happens, until voiceHoldAfter passes without a detection.
	last := t0.Add(confirmAt)
	if got = vac.mergeWithCacheAt("40m", nil, last.Add(voiceHoldAfter-time.Second)); len(got) != 1 {
		t.Fatal("dropped before voiceHoldAfter passed")
	}
	if got = vac.mergeWithCacheAt("40m", nil, last.Add(voiceHoldAfter+time.Second)); len(got) != 0 {
		t.Fatal("still held after voiceHoldAfter")
	}

	// Never strong enough: plenty of looks, none reaching minSNR.
	for i := 0; i <= 60; i += 5 {
		if got = vac.mergeWithCacheAt("80m", act(3750000, 8), t0.Add(time.Duration(i)*time.Second)); len(got) != 0 {
			t.Fatalf("confirmed a station whose best look was 8 dB: %+v", got)
		}
	}

	const band = "test-interval"
	if !voiceScanDue(band, t0) || voiceScanDue(band, t0.Add(voiceScanInterval/2)) || !voiceScanDue(band, t0.Add(voiceScanInterval)) {
		t.Fatal("voiceScanDue: one scan per voiceScanInterval")
	}
	if !voiceScanDue(band, t0) {
		t.Fatal("voiceScanDue: frames whose clock went back must be scanned")
	}
}

// TestVoiceCacheShowsAStationOnce: two confirmed entries that have come to
// describe one station, its estimate having wandered 2 kHz, are shown once.
func TestVoiceCacheShowsAStationOnce(t *testing.T) {
	vac := &VoiceActivityCache{cache: make(map[string]map[uint64]*CachedVoiceActivity)}
	act := func(dial uint64) VoiceActivity {
		return VoiceActivity{EstimatedDialFreq: dial, StartFreq: dial - 2700, EndFreq: dial - 300, Mode: "LSB", Confidence: 0.9, SNR: 15}
	}
	t0 := time.Now()
	var got []VoiceActivity
	for i := 0; i <= 6; i++ {
		got = vac.mergeWithCacheAt("80m", []VoiceActivity{act(3710000), act(3740000)}, t0.Add(time.Duration(i)*5*time.Second))
	}
	for i := 7; i <= 13; i++ {
		got = vac.mergeWithCacheAt("80m", []VoiceActivity{act(3712000), act(3740000)}, t0.Add(time.Duration(i)*5*time.Second))
	}
	vac.mu.RLock()
	entries := len(vac.cache["80m"])
	vac.mu.RUnlock()
	if entries != 3 || len(got) != 2 || got[0].EstimatedDialFreq < 3710000 || got[0].EstimatedDialFreq > 3712000 || got[1].EstimatedDialFreq != 3740000 {
		t.Fatalf("%d entries showing %+v; want three entries, of which two shown: 3710-3712 kHz and 3740 kHz", entries, got)
	}
}
