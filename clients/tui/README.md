# UberSDR Terminal Client

A spectrum, waterfall and audio receiver that runs entirely in a terminal, on
Linux, macOS and Windows.

It connects to the same `/ws/user-spectrum` endpoint as the web UI and the
other clients, so it needs no server-side changes.

```
 m9psy.tunnel.ubersdr.org ● live    span 205 kHz │ VFO 7.100000 MHz │ AUTO -119/-75 dB │ wheel zoom │ split │ 13 fps
    -75  █                                            │          ██                 █              █
    -86  █                     █▅                     │          ██                 ██             █
   -108  █ ▂▃▄▄▄▄▃▁           ▃██▁▂▂▂▁                │   ▁▃▅▆▇████▆▅▃▁         ▁▃▅▆██▆▅▄▂         █
   -119  ███████████████▇▆▆▇███████████████▇▅▄▄▅▆███████████████████████████████████████████████████
  -0.0s  ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀
  -0.9s  ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀
         7.0000              7.0500                7.1000                7.1500               7.2000
 f tune · v view · a auto · w wheel · i receiver · ? help · q quit
```

## Why it is a separate module

This client is **pure Go**, audio included. That is what makes
`CGO_ENABLED=0` cross-compilation work, so binaries for ARM and every other
target build from any machine with no cross toolchain, sysroot or emulator. It
has its own `go.mod` to keep the CGO dependencies of the other clients out of
the graph.

Audio is the part where that took work, since the obvious libraries all need C:

- **Opus** decodes through `github.com/pion/opus`, a pure-Go implementation,
  rather than binding libopus as `clients/go` and `clients/ubersdr-audio` do.
  The server encodes with `AppVoIP` at 12 kHz, which selects SILK — the layer
  the pure-Go decoder implements. Opus always reconstructs at 48 kHz, so that
  is the playback rate regardless of the channel's own sample rate.
- **Playback on Linux** goes through `github.com/jfreymuth/pulse`, a pure-Go
  implementation of the PulseAudio wire protocol. ALSA and PortAudio bindings
  need a C toolchain per target; PipeWire speaks the same protocol, so this
  covers effectively every modern desktop Linux.
- **Playback on macOS and Windows** uses `oto`, which reaches CoreAudio and
  WASAPI through `purego`. oto needs CGO for ALSA on Linux, which is why Linux
  takes the PulseAudio path instead.

If the pure-Go Opus decoder ever meets a frame it cannot handle, the frame is
dropped rather than tearing down the stream.

- **Lossless audio** decodes through `pcm_predictive.go`, a byte-for-byte copy
  of the decoder the other Go clients carry, checked against a stream the
  server's own encoder produced (`testdata/pcmv4_stream.bin`). It is pure Go
  and integer throughout — no floating point anywhere in the predictor — which
  is what makes the lossless claim mean the same thing on this client as in a
  browser. See [Lossless audio](#lossless-audio).

The terminal layer is [tcell](https://github.com/gdamore/tcell), a from-scratch
Go implementation of what ncurses does (including terminfo handling), so there
is no ncurses library to link either.

## Build

```bash
go build -o ubersdr-tui .
```

For release binaries across all platforms:

```bash
./build.sh                 # everything
./build.sh linux-arm64     # or just one target
```

That produces static, dependency-free binaries in `build/`:

| Target | Notes |
| --- | --- |
| `linux-amd64` | |
| `linux-arm64` | Raspberry Pi 4/5 (64-bit OS), Apple silicon Linux VMs |
| `linux-armv7` | Raspberry Pi 2/3, 32-bit OS |
| `linux-armv6` | Raspberry Pi 1 / Zero |
| `darwin-amd64`, `darwin-arm64` | must be notarised before publishing — see below |
| `windows-amd64`, `windows-arm64` | Windows Terminal recommended |

## Releasing

The eight binaries hang off the rolling `latest` release on GitHub, under the
names the download buttons at [ubersdr.org](https://ubersdr.org) point straight
at — `ubersdr-tui-<platform>` — so those names are constants and a release
replaces the assets rather than adding new ones.

```bash
./build.sh --publish             # all eight into build/, then upload the six
                                 # that need no signing. Asks before uploading;
                                 # --yes answers it in advance.
./notarise-mac.sh --publish      # sign + notarise the two darwin ones, then upload them
```

`--publish` uploads what *that run* built, not whatever is in `build/`: after
`./build.sh linux-amd64 --publish` exactly one asset moves, so a partial build
cannot quietly put a month-old binary back on the release under a name that says
nothing about its age. The darwin pair is always held back — it has no
`.gatekeeper-ok` marker until `notarise-mac.sh` writes one — and the run says so
rather than skipping them silently.

Build from a clean tree when publishing. The version is
`git describe --tags --always --dirty`, stamped into the binary and printed by
`-version`, so an uncommitted change ships as `…-dirty` and the eight binaries
disagree about what they are.

The macOS pair cannot simply be uploaded. Gatekeeper refuses a *downloaded*
binary that is not signed with a Developer ID certificate and notarised by
Apple, and for a command-line tool the refusal is `zsh: killed` — exit 137, with
nothing said about why, which reads as a broken download rather than as a policy.
`notarise-mac.sh` is what makes them pass: it ships them to a Mac over ssh
(`MAC_HOST`, default `macbook`), signs them with the hardened runtime, submits
them to Apple's notary service, waits for the verdict, brings the signed binaries
back, and writes a `build/<binary>.gatekeeper-ok` marker beside each one that
Apple accepted. `--publish` then uploads only the binaries that got that far. It
is the same shape, and mostly the same code, as `clients/electron/build-mac.sh`,
which does this for the dmgs — its header documents the credentials both share.

```bash
./notarise-mac.sh --check        # can that Mac sign and notarise? nothing else
./notarise-mac.sh                # sign, notarise and verify; no upload
./notarise-mac.sh --arch=arm64   # just the one
./notarise-mac.sh --build        # rebuild the darwin pair first
```

Two things about it are worth knowing before trusting its output:

- **Nothing is stapled.** A notarisation ticket can only be stapled to an `.app`,
  a `.dmg` or a `.pkg`; a bare Mach-O has nowhere to put one. Apple records the
  ticket and Gatekeeper looks it up *online* on first run, which is why these
  are still published as plain binaries — no installer, no renamed assets. A
  first run with no network can still be refused. A `.pkg` would fix that and
  would need a Developer ID **Installer** certificate, which this account does
  not have.
- **`spctl` is not the test.** `spctl -a -t exec` answers "rejected (the code is
  valid but does not seem to be an app)" for a binary that is perfectly
  notarised — it assesses bundles, not loose executables. The script therefore
  gates on `notarytool` returning `status: Accepted` together with a passing
  `codesign --verify`, and records the spctl line as information. Gating on
  spctl, as the dmg script legitimately does, would block every good build here.

To check the real thing rather than the metadata, quarantine a copy on a Mac
exactly as a browser download would be and run it:

```bash
xattr -w com.apple.quarantine "0083;00000000;Safari;" ubersdr-tui-darwin-arm64
./ubersdr-tui-darwin-arm64 -version    # exit 0 notarised, exit 137 (SIGKILL) not
```

The Linux and Windows binaries are unsigned and need no ceremony, though Windows
does show a SmartScreen warning on first run.

## Run

With no arguments it opens the receiver picker:

```bash
./ubersdr-tui
```

Or connect directly:

```bash
./ubersdr-tui -server localhost:8080
./ubersdr-tui -server https://m9psy.tunnel.ubersdr.org
./ubersdr-tui -server 192.168.1.50:8080 -freq 7100 -span 200 -view waterfall
```

### Flags

| Flag | Meaning |
| --- | --- |
| `-server` | A receiver name from the public directory, `host:port`, or a full `http(s)://` URL. Empty opens the picker. |
| `-tls` | Force TLS. Implied by an `https://` URL. |
| `-password` | Bypass password: lifts the session limit and unlocks the wide IQ modes the receiver keeps for authorised users. Checked at startup — see [Passwords](#passwords). |
| `-freq` | Initial frequency in kHz (0 = the receiver's own default). |
| `-mode` | Initial demodulation mode (empty = the receiver's own default). |
| `-bw` | Filter edges in Hz as `low:high` (empty = the mode's own default). |
| `-squelch` | Squelch threshold in dB of SNR (0 = off). |
| `-lossless` | Ask for the lossless format instead of Opus: the demodulator's own samples, bit for bit, for about twice the bandwidth. |
| `-min-margin` | IQ modes only: dB of quantisation margin under the noise floor (10–60, default 15; 0 asks for a lossless IQ stream). |
| `-headless` | No display: tune and stream the audio, for scripts and services. |
| `-span` | Initial span in kHz (0 = server default). |
| `-view` | `spectrum`, `waterfall` or `split` (default `split`). |
| `-bars` | Draw block bars instead of the higher-resolution braille spectrum. |
| `-no-audio` | Watch the spectrum without opening an audio channel. |
| `-stdout` | Write the demodulated audio to stdout as raw PCM. Needs a pipe or a redirect. |
| `-stdout-wav` | The same, with a WAV header, so a redirected file plays anywhere. |
| `-no-device` | Do not open a sound device; useful with `-stdout`. |
| `-device` | Output device: an index from `-device list`, or part of its name. |
| `-4` | IPv4 only: never dial a receiver or the directory over IPv6. LAN discovery is IPv4-only regardless. |
| `-version` | Print the version and exit. |

## Headless

`-headless` drops the display: it connects, tunes, and puts the audio wherever
it was told to. It opens **no spectrum socket at all** — a session nobody is
watching has no use for one, and not asking saves the receiver a channel.

```bash
# record 20 m for ten minutes
timeout 600 ubersdr-tui -headless -server m9psy -freq 14074 -mode usb \
    -stdout-wav -no-device > ft8.wav

# listen to a remote receiver through a named output, nothing on screen
ubersdr-tui -headless -server https://sdr.example.org -freq 7100 -mode lsb -device steinberg

# a narrow CW filter, piped into something else
ubersdr-tui -headless -server nb3a -freq 14050 -mode cwu -bw -250:250 \
    -stdout -no-device | my-decoder
```

Everything it says goes to **stderr**, since stdout may be carrying the audio:
one summary line on start, then whatever the connection reports.

```
m9psy.tunnel.ubersdr.org — 7.100000 MHz LSB, filter -2700/-300 Hz → stdout (wav)
audio connected
```

**Choosing the output device.** `-device list` prints what there is and exits —
to stderr, so it stays readable while stdout is being piped:

```
$ ubersdr-tui -device list
output devices:
   0  System default
 * 1  Steinberg UR24C Analogue Surround 4.0
   2  HDMI Output
   (* is the sound server's current default, which is what index 0 follows;
    -device takes an index or part of a name)
```

Then `-device 1`, or `-device steinberg` — any part of the name, case
insensitively, as long as it picks out one device. Both forms exist because they
fail differently: an index is quick to type from the listing, but the order
moves when something is plugged in or the sound server restarts, so **a service
that has to come back to the same speakers should name them**. A name matching
several devices is refused with the candidates rather than guessing. `-device`
works with the display too, where it sets the device the session starts on.

Enumeration is a Linux feature: it comes from PulseAudio, and on macOS and
Windows the backends expose no such API, so the list there is the system default
alone and the output is chosen in the OS sound settings.

`-freq` and `-mode` fall back to the receiver's own defaults, exactly as they do
with the display. `-bw` takes the filter as **`low:high` in Hz** — the same pair
of edges the rest of the client uses, so a lower-sideband filter is two negative
numbers (`-2700:-300`) and a CW filter straddles zero (`-250:250`). It is
clamped to what the mode can carry. `-squelch` takes a threshold in dB of SNR
and works in both modes.

`SIGINT` and `SIGTERM` shut it down properly rather than killing it, which is
what finishes a WAV capture's header — so `systemctl stop` and Ctrl-C both leave
a valid file.

### Passwords

`-password` carries a receiver's bypass password. It buys two things: the
session time limit is lifted, and the wide IQ modes the operator has not made
public become available.

```bash
./ubersdr-tui -server m9psy -password hunter2
```

It is checked at startup, in the `/connection` handshake, before any socket is
opened — so a wrong one is a startup error rather than something to discover
later from a session that will not play. There are three answers, and the client
distinguishes them because the receiver's own message does not:

| What happened | What you get |
|---|---|
| The password matched | The session is bypassed; the client says so |
| It did not match | Refused at startup, naming `-password` as what needs fixing |
| The receiver has no bypass password | The session opens as a public one, and the client says `-password` had no effect |

That third case is the one worth having: a receiver with no bypass password
configured accepts any password and grants nothing, so without the check you
would be left working out why a session you thought was privileged has session
limits and no wide IQ. A receiver that *does* have one refuses a password that
does not match outright, so reaching that state means the password was not
wrong — there was nothing for it to unlock.

The bypass can also come from the operator putting your address on their list,
which is indistinguishable from a working password and makes no difference to
what follows, so it is not reported as a password problem.

The password goes to the spectrum and audio sockets as well as the handshake:
the server re-checks the bypass at each one, so a password that reached only the
handshake would open a privileged session that then behaved like a public one.

### Human check

Some receivers only let people in who have passed a quick human check. The
client then opens the receiver's page for it in your web browser, and connects
as soon as it is done. Over ssh, or with no desktop, it shows the link for you to
open yourself; `-headless` prints it to stderr. The receiver is remembered, for a
day unless its operator says otherwise. A working `-password` skips the check.

## Choosing a receiver

**`-server` takes a receiver name as well as an address.** Anything with a
scheme, a port or a dot is used as given; a bare word is looked up in the public
directory by callsign or name, so `-server m9psy` finds
`m9psy.tunnel.ubersdr.org` on its own. An exact callsign wins; anything else has
to match one receiver, and a name that matches several is refused with the list.

Press `i` at any time to open the picker and switch receivers without
restarting. It has three sources:

- **Public** — the directory at `instances.ubersdr.org`, sorted so receivers
  with free slots come first, then by best SNR.
- **Local** — receivers on your network, discovered via mDNS
  (`_ubersdr._tcp`), the same mechanism the Python and Go clients use.
- **Manual** — type a `host:port` or URL. A bare hostname assumes port 8080.

**Just start typing to search.** The list narrows on every keystroke, matching
callsign, name, location or address — no key needed to enter a search mode.
Because every printable key is search text, navigation is on the arrows and
paging keys: `↑` `↓`, `PgUp` `PgDn`, `Home` `End`. `Backspace` edits the search,
`Esc` clears it (and closes the picker when the search is already empty), and
`^U` clears it outright. `Tab` switches source.

**Or use the mouse.** The wheel scrolls the list, a click highlights the
receiver under the pointer, and a second click on the one already highlighted
connects to it. Two clicks rather than one for the same reason the keyboard asks
for `enter` after the arrows: connecting tears down the current session and
opens another, which is too much to hang on a single stray click.

## Keys

Two things move independently: the **VFO**, which is what the radio is tuned to,
and the **view**, which is what the display shows. They have separate keys.

| | |
| --- | --- |
| **Tuning — moves the radio** | |
| click | set the VFO |
| click the frequency | type a frequency, as `f` does |
| click the mode | cycle demodulation mode, as `M` does |
| click a bookmark | tune to it, taking its mode and filter |
| `b` | browse and search the receiver's bookmarks |
| `f` | type a frequency |
| `c` | centre the view on the VFO |
| `↑` `↓` | tune up / down one step |
| `PgUp` `PgDn` | tune ten steps |
| `s` / `S` | cycle the tuning step (10 Hz … 10 kHz, default 500 Hz) |
| wheel | tune, when the wheel is in tune mode (`w`) |
| **View — moves the display** | |
| drag | pan |
| `←` `→` | pan, `shift`+`←` `→` for a fine step |
| **Zoom** | |
| wheel | zoom, in at the cursor and out from the centre |
| `w` | switch the wheel between zoom and tune |
| `+` `-` | zoom in / out |
| `z` | zoom holds the centre or the dial |
| `0` | reset to full span |
| **Display** | |
| `v` | cycle spectrum / waterfall / split |
| `<` `>` | resize the split |
| `B` | braille (2x resolution) or block bars |
| `p` | peak hold — marks the highest level each position has reached, decaying slowly |
| **Scaling — the dB window, not the audio filter** | |
| `a` | auto / manual |
| `[` `]` | lower / raise the noise floor |
| `{` `}` | lower / raise the ceiling |
| **Audio** | |
| `m` | mute / unmute |
| `M` | cycle demodulation mode |
| `A` | auto sideband either side of 10 MHz |
| `,` `.` | narrow / widen the audio filter |
| `x` | output channel: both / left / right |
| `g` | signal meter: dBFS or SNR |
| `n` | cycle server-side noise reduction |
| `t` / `T` | raise / lower the squelch threshold (SNR) |
| `L` | switch the audio format between Opus and lossless (reconnects the stream) |
| `M` | cycle the mode, including the IQ modes this session is allowed |
| `d` | audio settings: outputs, volume, mode, exact filter edges |
| **Chat** | |
| `C` | open the chat, on receivers that run one |
| `@` | in the chat: start a mention, `tab` completes it |
| `/leave` | typed in the chat: leave it, keeping the display |
| **Other** | |
| `i` | pick another receiver |
| `?` | help overlay |
| `q` | quit |

## Audio

Audio starts automatically and unmuted as soon as there is a frequency to tune
to — this is a receiver. `m` mutes and unmutes. If you only want the spectrum,
`-no-audio` skips opening an audio channel entirely, which also saves the server
a demodulator.

The audio stream is a **separate WebSocket sharing the spectrum session's
UUID**, so the server counts you as one user rather than two. It asks for
`format=opus&version=4`, the most compact combination on offer, and the decoded
passband is shaded
across both the spectrum and the waterfall so it is obvious what is being
demodulated — the shading is offset to one side of the marker for sideband
modes, and dims when muted.

Every change of mode, frequency or filter retunes in place — the server reuses
the same radiod channel, which is far cheaper than reconnecting. That includes
moving between a narrow mode (`usb`, `lsb`, `cwu`, `cwl`, 12 kHz channel) and a
wide one (`am`, `sam`, `fm`, `nfm`, 24 kHz): the server rebuilds its Opus
encoder when the channel's rate changes.

That last part needed a server fix. An encoder left configured for the old rate
reads 20 ms of 24 kHz audio as 40 ms and emits a 40 ms frame, which decodes to
twice as many samples and plays at half speed an octave low. No client can
recover from it, because an Opus frame's duration is carried in the bitstream —
decoding at a different rate changes the sample count but not the duration. If
you point this client at a receiver predating that fix, expect AM and FM to play
at half speed after switching from a sideband mode.

The packet header carries the channel's sample rate and channel count. On the
Opus path neither affects the playback rate — Opus always reconstructs at
48 kHz — but the channel count decides whether a frame is folded to mono. On the
lossless path the rate decides everything, since those packets carry the
channel's own samples. Both are shown in the `d` panel, along with which format
the packets are actually arriving in.

Protocol version 4 is the only one this client reads, and its header is where
that shows: a flags byte and then only the fields that changed since the last
frame, typically about four bytes against the 21 versions 1–3 spent on every
one. At 50 frames a second that is 0.84 kB/s, between 12% and 19% of an Opus
stream, the frames being small enough that the fixed header was a sixth of one.
Being variable-length, where the Opus packet starts has to be parsed rather than
assumed. A receiver older than 0.1.63 cannot serve version 4 — it clamps the
request to 1–3 and answers with version 1 instead of refusing — and the client
says so rather than dropping every frame in silence.

### Lossless audio

`-lossless` asks the server for the demodulator's own samples rather than Opus:

```bash
./ubersdr-tui -server m9psy -lossless
```

It is also a live control: `L` switches format on a running session, and the
audio panel's **Format** row does the same thing. Both reconnect the audio
socket, because the format is negotiated in the query string and there is no
command for it — but the session UUID is unchanged, so the server keeps the same
radiod channel and the same seat, and the audio comes back in well under a
second. Measured against a live receiver: 97 ms from the keypress to the first
lossless packet playing.

Both formats are decoded whatever is asked for, because the server chooses per
packet rather than once per session. Asking for Opus and being sent lossless is
what a receiver built without libopus does, and that plays here now rather than
dropping the socket; asking for lossless and being sent Opus is possible too.
The `d` panel shows both: the **Format** row is what has been asked for, the
**Stream** row below it what is actually arriving. A session that gets something
other than what it asked for also says so once in the status line.

**What it costs.** About twice the bandwidth. Measured on one receiver over
eight-second windows, a quiet 40 m LSB channel ran 11.1 kB/s against Opus's 5.5,
and a busy 20 m one 11.9 against 5.8 — the lossless side varying with the signal
where Opus spends the same on both, since a predictor's residuals are as large
as the thing it failed to predict. CPU is not a consideration on either path.

**What it is.** From protocol version 4 the lossless format is a predictive
codec, not the zstd wrapper the name `pcm-zstd` still carries in the query
string. Each sample is predicted from those before it by an adaptive filter and
only the Rice-coded error is sent; the filter is backward adaptive, its taps
derived from samples already decoded, so no coefficients travel and this side
recomputes them independently. All of it is integer arithmetic with shifts, so
the two ends agree bit for bit on every platform. zstd, which versions 1–3 used,
made this data *larger*: it is an LZ77 matcher over bytes, and a band-limited
signal has no repeated byte strings, only the sample-to-sample correlation a
predictor extracts and a byte matcher cannot see.

`pcm_predictive.go` is a byte-for-byte copy of the file the other Go clients
carry, deliberately: a drift between two implementations of a bit-exact codec is
invisible until the audio turns to noise. `TestPCMv4DecodesServerStream` decodes
a stream the server's own encoder produced and hashes the samples that come out,
so a change that breaks one client breaks all of them at once.

**Rate conversion.** Opus hides a problem that lossless does not: it
reconstructs at 48 kHz whatever it was fed, so the whole output path — mixer,
sound device, `-stdout` stream and the WAV header it writes — assumes that one
rate. Lossless packets carry the channel's own samples instead, at 12 kHz for
the sideband and CW modes and 24 kHz for AM and FM, so `resample.go` brings them
up to 48 kHz with a polyphase windowed-sinc interpolator before anything
downstream sees them.

Converting here rather than following the channel rate downstream is much the
cheaper answer. The rate changes with *mode*, so following it would mean
reopening the sound device on every mode change — audible, occasionally slow,
and able to fail outright when something else has taken the device meanwhile.
Interpolating costs a few hundred multiplies per packet and cannot fail. Nothing
about the lossless claim is weakened by it: the samples the server encoded are
reconstructed exactly, and what follows is the same band-limited signal
expressed at a higher rate, which is what the sound card would have done to it
anyway — only with a real filter rather than whatever the device happens to use.

### IQ modes

The receiver will send the quadrature baseband instead of demodulating it, which
is what feeds a decoder, an external SDR program or a recording you mean to
process later. There are five, distinguished only by their channel rate:

| Mode | Rate | Widest the stream can be | Availability |
|---|---|---|---|
| `iq` | 12 kHz | up to 48 kB/s | always |
| `iq48` | 48 kHz | up to 192 kB/s | if the receiver offers it |
| `iq96` | 96 kHz | up to 384 kB/s | if the receiver offers it |
| `iq192` | 192 kHz | up to 768 kB/s | if the receiver offers it |
| `iq384` | 384 kHz | up to 1.5 MB/s | if the receiver offers it |

```bash
# 384 kHz of 20 m, straight into a file another tool can read
./ubersdr-tui -server m9psy -headless -mode iq384 -freq 14074     -no-device -stdout-wav > 20m.wav
```

**What the receiver allows.** The four wide modes are gated, and which of them a
session may use depends on who is asking — a bypassed session (an IP on the
operator's list, or `-password`) gets all four, everyone else gets only those the
operator has published. That answer comes back from the `/connection` handshake,
in `allowed_iq_modes`, and it is the only place it exists: it cannot be read off
the receiver's description because it is not a property of the receiver. So the
check happens once the handshake answers, which is after `-mode` has been
applied — `M` and the audio panel then cycle only through what is on offer, and
a `-mode` the session cannot have falls back to USB with the reason on the
status line. Headless says so and stops instead, since it has no display to show
a fallback on. Plain `iq` is never gated and never appears in that list.

**The filter is fixed.** All five carry the whole quadrature baseband, so there
is nothing to narrow: the wide modes are never sent a bandwidth at all — the
server keeps the radiod preset's — and `iq` is sent exactly the preset's own
±6 kHz, which is what makes selecting it move no filter. The `,` and `.` keys,
and the audio panel's filter rows, say so rather than appearing to work.

**Always lossless.** There is no Opus encoder for RF, so the receiver serves IQ
losslessly whatever `-lossless` or `L` says. Those still matter either side of
an IQ mode, and the audio panel's Stream row shows what is actually arriving.

**Reduced depth (`-min-margin`).** IQ streams are large, and most of that is
depth nobody can use. The server will requantise each packet before coding it,
and what you ask for is a *margin* rather than a bit depth: how far under the
band's own noise floor the quantisation floor must stay. A depth means something
different on every band — the server's own measurements put ten bits at 50 dB of
headroom on a dead 6 m band and 9 dB on medium wave — while a margin means the
same thing wherever the receiver is pointed.

The range is 10 to 60 dB and the default is 15. At 15 dB the added floor stays
at about what the receiver's own readings resolve (0.14 dB); 10 dB trades a
small visible lift (0.41 dB on paper, 0.2 to 0.3 dB as delivered) for fewer
bytes, and below that it becomes audible. Above 60 the request buys almost
nothing. `0` asks for the lossless stream instead, which keeps an
archival capture honestly labelled rather than marked lossy and shifted by zero.

Measured on one receiver, `iq384` on 20 m over six-second windows:

| `-min-margin` | Wire rate | Saving |
|---|---|---|
| `0` (lossless) | 1110 kB/s | — |
| `15` (default) | 354 kB/s | 68% |
| `26` | 522 kB/s | 53% |
| `60` | 1045 kB/s | 6% |

Changing it needs no reconnect: the depth is chosen per packet and the shift
travels in the packet, so a new margin takes effect on the next one. The audio
panel's **IQ margin** row moves it live, and switching into an IQ mode is what
makes a margin set earlier take effect.

### Two outputs

There are two places the audio can go, and each is independent: **the sound
device**, **stdout**, both at once, or neither.

```bash
# play it through the system player instead of opening a sound device here
./ubersdr-tui -server localhost:8080 -stdout -no-device | aplay -f S16_LE -r 48000 -c 1

# record it
./ubersdr-tui -server localhost:8080 -stdout -no-device | sox -t raw -r 48000 -e signed -b 16 -c 1 - out.wav

# both at once: local speakers *and* a recording
./ubersdr-tui -server localhost:8080 -stdout | sox -t raw -r 48000 -e signed -b 16 -c 1 - out.wav

# straight to a playable file, no converter in the way
./ubersdr-tui -server localhost:8080 -stdout-wav -no-device > radio.wav
```

**Stdout has to be redirected before the stream can start** — see below — so
starting with one of the flags is the usual way in. Both outputs are then
switchable while running, from the `d` panel: the device list has **Off — no
local playback** at its head, so the speakers are switched off by the same
control that chooses them, and a **Stdout** row cycles through off, raw and WAV.
To leave the choice until later, redirect at launch and turn the stream on when
you want it:

```bash
./ubersdr-tui -server localhost:8080 > radio.wav     # then d, Stdout, → → for WAV
```

### Raw or WAV

`-stdout` writes **headerless PCM**. That is what a pipe wants, because the
reader is told the format on its own command line — but it makes a poor file:
nothing infers the rate and channel count from an extension, VLC included, so a
bare `> radio.raw` leaves you with something no player will open.

`-stdout-wav` puts a 44-byte WAV header in front of the same samples, which is
what makes a redirected file work everywhere. The length is not knowable while
the stream is live, so the header goes out open-ended; **when stdout is a
regular file the real sizes are patched in as the client exits**, leaving a
capture that is exactly right rather than merely playable. Quit with `q` rather
than killing the process, or that last step is missed — the file still plays,
but tools will report a nonsense duration.

If you already have a headerless capture, tell the tool what it is:

```bash
# convert it once
sox -t raw -r 48000 -e signed -b 16 -c 1 radio.raw radio.wav
ffmpeg -f s16le -ar 48000 -ac 1 -i radio.raw radio.wav

# or play it where it lies
aplay -f S16_LE -r 48000 -c 1 radio.raw
ffplay -f s16le -ar 48000 -ac 1 radio.raw
vlc --demux=rawaud --rawaud-channels=1 --rawaud-samplerate=48000 --rawaud-fourcc=s16l radio.raw
```

What goes down the pipe is the stream **exactly as the receiver sent it** —
signed 16-bit little-endian, at the radio channel's own rate and channel count —
and deliberately *not* what the speakers get: volume, mute and channel routing
belong to the sound device, and applying them here would quietly ruin a
recording, or halve a pipe whenever the routing was set to one side. Server-side
squelch and noise reduction do apply, since those shape the audio before it is
ever sent.

That format follows the session rather than being fixed at 48 kHz:

| Session | Down the pipe |
|---|---|
| Opus (the default) | 48 kHz mono — Opus reconstructs at 48 kHz whatever it was fed |
| `-lossless`, a demodulated mode | 12 kHz mono (sideband, CW) or 24 kHz (AM, FM) |
| an IQ mode | 12 to 384 kHz, two interleaved channels |

Passing those through unconverted is the point. A lossless capture interpolated
to 48 kHz would not be the samples the receiver sent, which is the one thing
lossless is for; and 384 kHz IQ does not fit down a 48 kHz mono pipe at all. The
sound device still gets 48 kHz stereo — that conversion belongs to the device,
not to the pipe — and the audio panel's **Stdout** row names what is actually
going out, so the `aplay` line above is the one for a default session rather
than for every session.

The WAV form writes whatever it turns out to be into its header, so a capture
plays at the right speed with no arguments. A WAV header cannot follow a change
of stream shape once it is written, so **changing mode mid-capture ends it**
rather than leaving a file that lies about its own contents; the raw form has no
header, carries on, and says so on the status line instead.

This works because tcell drives `/dev/tty` rather than stdout, so the display
and the audio never meet. **The one thing it cannot do is write to a terminal**,
which is what stdout still is unless you redirect it — so there has to be a pipe
before the stream will start, whether it is asked for by `-stdout` or from the
panel. `-stdout` refuses at startup rather than filling the terminal with binary
noise; in the panel the row reads `off — stdout is a terminal`, the note under
the rows gives the command that fixes it, and that note turns red if you try
anyway, since the status line is behind the panel and a refusal reported there
would be invisible.

A reader that stalls costs audio, never the display — the queue drops the oldest
packets rather than blocking the event loop, the same bargain the local mixer
makes.

**Modes and default filters**, matching the web UI so a frequency sounds the
same in both:

| Mode | Filter | Limit |
| --- | --- | --- |
| `usb` | +50 … +2700 Hz | ±6 kHz |
| `lsb` | −2700 … −50 Hz | ±6 kHz |
| `cwu`, `cwl` | ±200 Hz | ±6 kHz |
| `am`, `sam` | ±5000 Hz | ±12 kHz |
| `nfm` | ±5000 Hz | ±12 kHz |
| `fm` | ±8000 Hz | ±12 kHz |

The limit is each mode's Nyquist frequency: the narrow modes run on a 12 kHz
channel and the wide ones on 24 kHz, so asking USB for ±12 kHz would be
imaginary bandwidth. With auto sideband on (the default), tuning across
10 MHz flips between LSB and USB following amateur convention, carrying your
filter width across rather than resetting it. Picking AM or CW is treated as
deliberate and is never overridden.

**Filter**: `,` and `.` move the outer edge — the one that carries the audio
bandwidth in every mode — in 100 Hz steps. `d` opens a panel for setting each
edge exactly, in 50 Hz steps.

**Signal meter**: a coloured bar at the right-hand end of the status row, red
through green. **Click it, or press `g`,** to switch between absolute level and
signal-to-noise.
Both come straight from the audio packet header — baseband power and, since
audio protocol version 3, the noise power over the same passband. dBFS runs
−127 … −33 (the S-meter's own span, S1 at −115 with 6 dB per S-unit), and SNR
runs −5 … 30: below 0 the channel is empty, 3–10 dB is weak but readable
speech, and 20 dB and up is armchair copy. That span was 30 … 60 while the
header carried a noise *density*, which made the subtraction S/N0 in dB·Hz
rather than an SNR.

**Server-side DSP**: `n` cycles the noise-reduction inserts the receiver
offers, starting from off, which is the default. The status bar always carries
`n NR:` with the current state — the active filter in uppercase (`NR2`, `DFNR`),
`off` when the receiver offers DSP but none is selected, or `n/a` when it offers
none at all. Those are
three different things. It is the first hint kept when the bar runs short of
width, since nothing else shows what the DSP is doing. The available filters come
from the `dsp` block of `/api/description` — a receiver that offers none says
so rather than showing a dead control. The `d` panel has the same control on
its own row, listing what is on offer.

The server is authoritative here: it may refuse an insert when the DSP is at
its user limit, so the display follows the `dsp_status` message it sends back
rather than assuming the request succeeded. The chosen insert is re-applied
after a reconnect, since each new session starts with none.

Parameters for each filter are not exposed; the web UI is the place for that.

**Squelch** gates the audio on signal-to-noise. `t` and `T` move the threshold
a decibel at a time, as does the `d` panel. It defaults to off.

The range is 1–46 dB, and stepping below 1 turns the gate off rather than
leaving a threshold that could never fire: at 0 dB the signal is level with the
noise and the gate would never close. Off is sent as the server's `-999`
sentinel rather than as `0`, since 0 dB is itself a valid threshold. The range
was 20–80 while the header carried a noise density and the figure being
thresholded was S/N0 in dB·Hz, some 34 dB above the true SNR on SSB.

The status bar shows `t/T SQ:` with the threshold and a **▼** while the gate is
actually closed, so it is obvious when silence is the squelch rather than a dead
band. That indicator reads the audio itself: the server substitutes silence
rather than dropping packets when gated, which is more reliable than
reimplementing its hang timer and hysteresis client-side. A frame counts as
silent below a small amplitude threshold, not at exactly zero — the PCM is
zeroed *before* Opus encoding and the codec is lossy, so a gated frame decodes
to near-silence.

**Output**: `d` lists output devices and lets you pick one, set volume, and
route audio to both channels, left only, or right only (`x` cycles that
directly). Left/right routing is handy when running two receivers side by side.

Device enumeration works on Linux. On macOS and Windows the client plays to
whatever the system default is — those backends expose no enumeration API, so
choose the output in the OS sound settings.

Typing a frequency accepts kHz by default (`7100` → 7.100 MHz). Add a suffix to
override: `7.1M`, `7100k`, `7100000Hz`.

**Where a session starts.** Receivers publish a starting point — the operator's
`default_frequency` and `default_mode`, in `/api/description` — and this client
uses it, tuning there and opening the view centred on it. The order is the same
as the Python client's: **what you asked for on the command line, then what the
receiver prefers, then the built-in fallback** of 14.175 MHz USB. Both values
are re-checked on arrival, since a receiver can name a frequency outside its own
tuning range or a mode this client has no demodulator for.

A mode that was asked for — by `-mode` or by the receiver naming its own —
holds against the 10 MHz sideband convention until you tune somewhere yourself:
a receiver whose default is USB on 40 m means it, and `A` would otherwise undo
that before the first frame arrived. The first tune hands the convention back.

## Chat

Some receivers run a chat; many do not. `/api/description` says which
(`chat_enabled`), and this client follows it: on a receiver without one the key
does nothing but say so, and the header and status bar carry no chat at all.

Where there is one, the socket opens with the session — it is the DX cluster
socket, `/ws/dxcluster`, which is where the server hosts chat, sharing the
spectrum session's UUID so you still count as one user. Subscribing is enough to
see who is in the room, so **the header shows the number of people in the chat
before you join anything**, right beside the `● live` indicator:

```
 m9psy.tunnel.ubersdr.org ● live chat 3 +2@     VFO 7.1000 MHz │ span 205 kHz │ …
```

It sits there rather than in the right-hand block because that block is shed
field by field on a narrow terminal, which is exactly when an unread message
would be dropped. Once you are **in** the chat it grows a `+n` for messages that
arrived while the panel was closed, drawn in the alert colour; a listener who
never joined sees the count alone, since nobody can address them. A message
naming you — `@yourname` — adds an `@` to that count.

`C` opens the panel over the running display. Type a username and press enter to
join: 1–15 characters, letters and digits plus `-` `_` `/`, which is the
server's own rule and is checked here first so a bad name is refused instantly
rather than after a round trip. After that the same line sends messages. `Esc`
closes the panel and leaves the chat running behind it; `/leave` leaves the chat
itself.

**Mentions** work both ways, as they do in the Python client. Typing `@`
followed by part of a name offers the people in the room — sorted, yourself
excluded — on the line above the input: `↑` `↓` choose, `tab` completes with a
trailing space, `Esc` dismisses the list before it closes anything. In the other
direction, a message naming you highlights **the `@yourname` token itself**
rather than the whole line, so it is findable in a wall of chat, and if the
panel is shut when it arrives the status line names who it was from and the
terminal bell rings once. The header's `@` stays until you open the panel.

**Your frequency and mode are published while you are in the chat**, which is
what makes a receiver's chat about radio: the panel's right-hand column shows
where everyone else is listening. Updates are sent only when something actually
changes and at most once a second, because the server rate limits them and
answers a breach with an error.

Two details are worth knowing. The subscription is a real handshake — measured
against a live receiver, anything sent immediately after `subscribe_chat` comes
back as *"you must subscribe to chat first"* — so nothing is sent until the
server confirms it. And the server replays its message buffer to every new
subscriber: that replay is history, so it fills the transcript without counting
as unread, and it replaces the transcript rather than appending to it, which is
what stops a reconnect showing everything twice.

## Display notes

**Session clock.** Receivers cap how long one session may run, and say so in the
`/connection` reply that every session begins with — `max_session_time`, in
seconds, zero for no limit. The top right corner counts it down every second,
`1h24m12s`, turning red for the last five minutes; a receiver that sets no limit
shows `unlimited` instead of a clock that never moves. The clock is the one
header field that is never shed on a narrow terminal, because a session ending
without warning is indistinguishable from a crash. Headless mode reports the
same limit in its startup line.

**Marker strip.** Two rows sit between the header and the panes: bookmarks on
top, the band plan directly above the spectrum where it reads as a ruler over
it. Both come from the receiver's HTTP API — `/api/bands` and `/api/bookmarks`,
the same endpoints the web and Python clients use — refreshed every five
minutes, because the bookmark list includes the EiBi broadcasts that are on air
*at that moment* and those turn over with the schedules. Bands are coloured by
their position in the receiver's list, so a band is the same colour here as in a
browser, and the widest are drawn first so a narrow segment nested inside one
stays visible.

A bookmark's `▾` sits on its exact column, with the name running whichever way
there is room for it, so a label near the right-hand edge is shifted without the
marker ever misreporting the frequency. A wide view holds far more bookmarks
than columns — a receiver carrying the EiBi schedule serves well over a thousand
— so labels are placed in order of usefulness and the rest fall away: the
receiver's own bookmarks before the EiBi ones, and within each, those nearest
the VFO. The strip gives up its rows on a terminal too short to spare them.

**Browsing bookmarks.** `b` opens the full list — everything the receiver
serves, in frequency order, over the running display. **Just start typing to
search**, as in the receiver picker: the list narrows on every keystroke and
matches the name, group, mode and frequency, the last in both the units it gets
quoted in, so `7074` and `7.074` both find FT8 on 40 m. Terms are matched
independently and all must hit, so `cw 20` finds `CW 20m` whichever field each
word lands in. Because every printable key is search text, navigation is on the
arrows and paging keys; `Esc` clears the search and closes the panel once the
search is already empty, and `^U` clears it outright.

`Enter` tunes to the highlighted entry with its mode and its filter, and brings
the view along when it is off-screen. Clicking a label on the strip does the
same thing without the panel. In both cases the mode is applied *after* the VFO
moves and without the automatic sideband switch: a bookmark that names LSB above
10 MHz means it, and the 10 MHz convention must not overrule it — the web and
Python clients skip the automatic switch for bookmarks for the same reason.

**Scaling.** In auto mode the dB window is anchored on the 10th percentile —
a representative noise floor, not its lowest outlier — and on the strongest
signal in the frame, with a **minimum range of 60 dB**. The minimum is what
stops the window collapsing onto the noise when a span has nothing strong in
it: without it the top follows the noise down and the floor appears to climb
the pane even though nothing has got louder. In practice the noise sits around
13–15% of the pane height and stays there as you tune across bands.

The top is capped 15 dB above the 99.9th percentile so a one- or two-bin spur
cannot squash the display. That reference has to be that high — at the 99th
percentile, a carrier narrower than 1% of the span does not move it and would
be clipped as though it were a spur. The window is eased between frames so the
scale doesn't jitter, and any manual adjustment switches to manual mode, since
an explicit change would otherwise be overwritten immediately.

**Waterfall.** Each history line records the frequency range it was captured
over, so **panning** keeps old lines aligned under the frequency axis instead of
smearing them sideways. That range comes from the frame itself — the server
stamps every frame with the centre frequency it was captured at — not from the
client's current config. Frames and config messages arrive on separate channels,
so pairing a frame with "the latest config" mis-stamps everything in flight
while the view is moving.

**Zooming restarts the history**, because a change of span makes stored lines
incomparable. Anchoring is what makes panning work, but after a zoom it squeezes
old rows into whatever sliver of screen their original span now occupies —
200 kHz of history lands in about two columns of a 30 MHz view, drawing a bright
vertical stripe through the whole history that reads as a signal which was never
there.

Each line also records the dB window it was captured under, and keeps it. Auto
ranging moves that window continuously; colouring stored lines with the *current*
window repaints the entire history every time it moves, so a carrier sitting
just under the visibility threshold suddenly appears as a stripe running all the
way back through time. Setting the scale by hand does re-colour history, which
is the point of setting it by hand.

Colour tracks the dB window, and the palette maps roughly 1 dB to a visible
step, so a noise floor that varies a few dB bin to bin genuinely looks mottled.
That is real data, not a rendering artifact.

**Resolution.** A receiver sends far more bins than a terminal has columns —
2048 bins into roughly 190 columns is about 11 bins per character cell. Both
panes therefore sample at *sub-cell* resolution to halve that:

- The spectrum uses braille, which packs 2×4 dots into a cell, filled from the
  trace down to the baseline. This is the default; `B` switches to block bars,
  which give finer vertical steps (8 per row) but only one sample per cell
  horizontally. Braille needs a font with braille glyphs — near-universal in
  monospace fonts, but `B` is the escape hatch.
- The waterfall packs two horizontally adjacent samples into each cell with the
  half-block glyph `▌`, the left sub-column in the foreground colour and the
  right in the background. Two pixels is the most a cell can hold *exactly*,
  since a cell has only those two colours.

  An earlier version packed 2×2 pixels using the quadrant glyphs, approximating
  four samples with two colours by splitting them into the two lowest-error
  groups. That is fine on smooth images and wrong for a noise floor: among four
  noisy samples there is always some largest gap, so it drew a hard two-colour
  edge in essentially every cell — measured at ~100%, at every realistic noise
  level — and re-rolled that pattern each frame as the display scrolled,
  inventing blocky structure that was never in the data. Pairing horizontally
  keeps the doubled frequency resolution and cannot invent anything, at one
  time step per row instead of two.

**Decimation.** Both panes aggregate: each sub-column shows the *maximum* of
every bin it covers, so narrow signals survive rather than being averaged into
the noise, and the two panes agree with each other.

This matters more than it sounds. Point-sampling one bin per screen position —
the obvious implementation — drops the other four or five, and *which* signals
survive depends on where the sample happens to land on the bin grid. That
mapping shifts whenever the view pans or zooms, so isolated cells light up and
go dark essentially at random: the waterfall sparkles, and disagrees with the
spectrum drawn directly above it. Sub-column ranges tile the bin array exactly,
each bin covered once and none twice, so a single strong bin lights exactly one
sub-column.

**Zoom.** The server snaps every requested bin bandwidth to a fixed ladder
(`0.5, 1, 2, 5, 10, 20, 50, 100, 200, 300, 500, 1000, 2000, 5000`, then
unrounded above that). Zooming therefore steps rung to rung rather than scaling
the span by a factor — a multiplicative step can ask for a value the server
rounds straight back to the rung it came from, which pins the span while the
centre keeps moving, so the view appears to slide sideways instead of zooming.
2000 Hz/bin is the trap: a ×1.5 step asks for 3000 and the server's `< 3500`
rule returns 2000.

Zooming *in* holds the frequency under the cursor at the same screen position,
so you can point at a signal and dive into it. Zooming *out* holds the centre
instead, so the view widens symmetrically and converges on the receiver's full
span; anchoring zoom-out to an off-centre cursor would slide the view sideways
rather than reveal more spectrum.

`+` and `-` have no cursor to anchor to, so `z` chooses what they hold: the
centre of the view, which is how they have always behaved, or the dial. On the
dial they hold it at the same place on screen in *both* directions — that it
stays put is the point, and unlike a cursor it is a frequency you chose, so
holding it on the way out does not slide the view somewhere arbitrary. A dial
outside the current view is centred on instead: holding keeps it at a fixed
fraction across the screen, and a fraction outside the view stays outside it, so
zooming after a pan would magnify empty spectrum forever. The header shows
`zoom dial` while it is on.

## Protocol

The client negotiates `mode=binary8`, the most compact encoding the server
offers: 8-bit bins with delta frames, roughly a quarter the bandwidth of
float32. It also decodes the float32 binary framing and gzip-compressed JSON,
so it works against older servers.

Before opening the WebSocket it performs the `/connection` precheck the server
requires, which is what surfaces a clear reason when a receiver is full or the
client is rate limited.

Every request it makes — HTTP and WebSocket alike — identifies itself as
`UberSDR_TUI/1.0`. That is part of the handshake rather than decoration: the
server records the User-Agent a session presented to `/connection` and refuses
to open a socket for a UUID it has never seen one from.

Everything else it reads is a plain JSON GET: `/api/description` for the DSP
inserts a receiver offers, whether it runs a chat, and how far it tunes, and
`/api/bands` and `/api/bookmarks` for the marker strip. None of them is
required — a receiver serving none of them simply gets a display without those
parts.

**How far the receiver tunes** comes from `/api/description`'s `tuning_range`,
and is not always 0–30 MHz. The span follows the front end sample rate, so a
64.8 Msps RX888 covers 30 MHz while a 129.6 Msps one covers 60 MHz and has 6 m
in it. The client adopts the range on connect: it decides what `f` will accept,
where panning stops, and how far `-` zooms out. Switching receivers in the
picker re-reads it, and a receiver that publishes no range at all — an older
server, or one whose description could not be fetched — is treated as
10 kHz–30 MHz, which is exactly what this client assumed before the span became
configurable.

Chat, when there is one, is a third WebSocket: `/ws/dxcluster`, subscribed to
the chat stream only and sharing the same session UUID.

## Tests

```bash
go test ./...
```

The suite covers the binary protocol decoders, layout arithmetic across a wide
range of terminal sizes, the picker's key handling, and renders every view mode
to a simulated screen to catch panics. `TestAudioHeaderMatchesServer` reads
frames in `testdata/` that the **server's** encoder produced and checks the
parse field by field — the header carries forward what the server stopped
repeating, so an error there is silent rather than loud.
`TestPCMv4DecodesServerStream` does the same for the lossless path: it decodes
a packet stream the server's encoder produced and hashes the samples that come
back, which is the whole bit-exactness claim in one assertion.

These reach the network and are skipped unless enabled:

```bash
UBERSDR_TEST_SERVER=https://example.org go test -run TestLiveServer -v
UBERSDR_TEST_SERVER=https://example.org go test -run TestLiveLossless -v
UBERSDR_TEST_SERVER=https://example.org go test -run TestLiveFormatToggle -v
UBERSDR_TEST_SERVER=https://example.org go test -run TestLiveIQ -v
UBERSDR_TEST_SERVER=https://example.org go test -run TestLiveTuningRange -v
UBERSDR_TEST_SERVER=https://example.org go test -run TestLiveModeSwitchSpeed -v
UBERSDR_TEST_DIRECTORY=1 go test -run TestLivePublicDirectory -v
UBERSDR_TEST_MDNS=1 go test -run TestLiveLocalDiscovery -v
```

## Limitations

- Spectrum only — there is no audio, and therefore no demodulator. The VFO is
  a marker for reading frequencies off the display.
- Mouse support depends on the terminal. Click, drag and wheel work in every
  common emulator; a few minimal ones report only clicks.
- The waterfall keeps 512 lines of history regardless of terminal height.
