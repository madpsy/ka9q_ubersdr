package main

import (
	opus "gopkg.in/hraban/opus.v2"
)

// The coded bandwidth of a listener's Opus stream.
//
// By default libopus codes as wide as the sample rate allows: at the 12 kHz the
// SSB and CW modes run at, the bands up to 6 kHz. A sideband or CW filter stops
// long before that -- 2.7 kHz for the default USB -- so the bands above it hold
// nothing, yet the encoder still analyses and codes them for every frame of
// every listener. Telling it the audio stops at 4 kHz (OPUS_SET_MAX_BANDWIDTH
// narrowband) skips that work: 14-16% of the encode time on a Raspberry Pi 5,
// an i7-6700 and Apple silicon alike, at complexity 3 and 48 kbit/s.
//
// Nothing a client relies on changes. The stream is standard Opus at the same
// sample rate, decoded the same way; only the bandwidth field of each packet
// says narrowband, which every decoder handles, since libopus moves between
// bandwidths by itself in ordinary use. Everything inside the passband is coded
// as before, and the bits that went on empty bands go to it instead.
//
// The cap follows the filter. It applies only while the highest audio
// frequency the filter passes is at most narrowbandCapMaxAudioHz -- below the
// 4 kHz the narrowband edge sits at, with room for the filter's skirt -- and
// lifts the moment the filter is widened past it, on the live encoder, without
// a reconnect.
//
// Only the 12 kHz sideband and CW modes are capped. AM and SAM pass audio out
// to their filter edge, 5 kHz by default, so 4 kHz would cut it. FM and NFM are
// left alone entirely: after demodulation their audio bandwidth is set by the
// transmission, not by the RF filter, so the filter says nothing safe to cap by.
const narrowbandCapMaxAudioHz = 3600

// opusMaxBandwidthFor returns the widest bandwidth worth coding for a channel
// in mode with the given filter edges, in Hz relative to the carrier.
func opusMaxBandwidthFor(mode string, low, high int) opus.Bandwidth {
	switch mode {
	case "usb", "lsb", "cwu", "cwl":
		// Edges are negative on the lower sideband; the audio frequency is
		// the distance from the carrier either way.
		if absInt(low) <= narrowbandCapMaxAudioHz && absInt(high) <= narrowbandCapMaxAudioHz {
			return opus.Narrowband
		}
	}
	return opus.Fullband
}

// sessionOpusMaxBandwidth is opusMaxBandwidthFor for a session's current mode
// and filter, read under its lock since a tune moves them.
func sessionOpusMaxBandwidth(s *Session) opus.Bandwidth {
	s.mu.RLock()
	mode, low, high := s.Mode, s.BandwidthLow, s.BandwidthHigh
	s.mu.RUnlock()
	return opusMaxBandwidthFor(mode, low, high)
}
