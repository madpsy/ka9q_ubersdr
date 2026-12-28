#!/usr/bin/env bash
# Runs the v2 protocol tests. Needs only esbuild and node — no npm install.
#
# These cover the two binary wire formats (spectrum SPEC frames and the v2 Opus
# audio header), which are the parts of the client where a silent off-by-one
# produces plausible-looking garbage rather than an error.

set -euo pipefail
cd "$(dirname "$0")"

command -v esbuild >/dev/null || { echo "esbuild not found" >&2; exit 1; }
command -v node >/dev/null || { echo "node not found" >&2; exit 1; }

# Node 21+ has a navigator of its own, a read-only getter, so a test's
# `globalThis.navigator = { serial, hid, ... }` was silently ignored and the
# FlexControl and RC-28 tests found no Web Serial or WebHID. Turn it off where
# the flag exists; older Node has no navigator to turn off.
if node --no-experimental-global-navigator -e '' 2>/dev/null; then
    export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--no-experimental-global-navigator"
fi

mkdir -p .build
# The OTH radar canceller's module is fetched, not committed (../fetch-othr.sh).
../fetch-othr.sh --if-missing
esbuild ../src/radio/spectrum-connection.js --bundle --format=cjs --platform=node \
    --outfile=.build/spectrum.cjs --log-level=warning
esbuild ../src/radio/audio-connection.js --bundle --format=cjs --platform=node \
    --outfile=.build/audio.cjs --log-level=warning
esbuild ../src/radio/socket-health.js --bundle --format=cjs --platform=node \
    --outfile=.build/sockethealth.cjs --log-level=warning
esbuild ../src/radio/constants.js --bundle --format=cjs --platform=node \
    --outfile=.build/constants.cjs --log-level=warning
esbuild tuningrange.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/tuningrange.cjs --log-level=warning
esbuild ../src/radio/pcm-stream.js --bundle --format=cjs --platform=node \
    --outfile=.build/pcmstream.cjs --log-level=warning
esbuild pcmcpu.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/pcmcpu.cjs --log-level=warning
esbuild pcmv4.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/pcmv4.cjs --log-level=warning
esbuild pcmv4wasmwire.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/pcmv4wasmwire.cjs --log-level=warning
esbuild marginwire.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/marginwire.cjs --log-level=warning
esbuild packetwire.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/packetwire.cjs --log-level=warning
esbuild marginclamp.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/marginclamp.cjs --log-level=warning
esbuild pcmv4scaled.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/pcmv4scaled.cjs --log-level=warning
esbuild opusv4.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/opusv4.cjs --log-level=warning
esbuild spectrumv2.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/spectrumv2.cjs --log-level=warning
esbuild bandspectrumv2.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/bandspectrumv2.cjs --log-level=warning
esbuild othr.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/othr.cjs --log-level=warning
esbuild ../src/lib/dsp.js --bundle --format=cjs --platform=node \
    --outfile=.build/dsp.cjs --log-level=warning
esbuild ../src/display/uiConfig.js --bundle --format=cjs --platform=node \
    --outfile=.build/uiconfig.cjs --log-level=warning
esbuild ../src/lib/palettes.js --bundle --format=cjs --platform=node \
    --outfile=.build/palettes.cjs --log-level=warning
esbuild opnotice.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/opnotice.cjs --log-level=warning
esbuild ../src/lib/format.js --bundle --format=cjs --platform=node \
    --outfile=.build/format.cjs --log-level=warning
esbuild ../src/lib/spectrogram.js --bundle --format=cjs --platform=node \
    --outfile=.build/spectrogram.cjs --log-level=warning
esbuild ../src/lib/bandSpectrum.js --bundle --format=cjs --platform=node \
    --outfile=.build/bandspectrum.cjs --log-level=warning
esbuild ../src/lib/ifSpectrum.js --bundle --format=cjs --platform=node \
    --outfile=.build/ifspectrum.cjs --log-level=warning
esbuild ../src/lib/ifShape.js --bundle --format=cjs --platform=node \
    --outfile=.build/ifshape.cjs --log-level=warning
esbuild ../src/lib/ifFit.js --bundle --format=cjs --platform=node \
    --outfile=.build/iffit.cjs --log-level=warning
esbuild ../src/lib/audioTint.js --bundle --format=cjs --platform=node \
    --outfile=.build/audiotint.cjs --log-level=warning
esbuild ../src/lib/audioStats.js --bundle --format=cjs --platform=node \
    --outfile=.build/audiostats.cjs --log-level=warning
esbuild scopepanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/scopepanel.cjs --log-level=warning
esbuild oliviapanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/oliviapanel.cjs --log-level=warning
esbuild ifpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/ifpanel.cjs --log-level=warning
esbuild startmap.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/startmap.cjs --log-level=warning
esbuild bandpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/bandpanel.cjs --log-level=warning
esbuild drmpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/drmpanel.cjs --log-level=warning
esbuild hdradiopanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/hdradiopanel.cjs --log-level=warning
esbuild dxpeditions.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/dxpeditions.cjs --log-level=warning
esbuild ncdxf.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/ncdxf.cjs --log-level=warning
esbuild spotspanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/spotspanel.cjs --log-level=warning
esbuild dxsearch.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/dxsearch.cjs --log-level=warning
esbuild lastspot.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/lastspot.cjs --log-level=warning
esbuild clockpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/clockpanel.cjs --log-level=warning
esbuild iqdemod.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/iqdemod.cjs --log-level=warning
esbuild dspequiv.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/dspequiv.cjs --log-level=warning
esbuild sidebands.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/sidebands.cjs --log-level=warning
esbuild placement.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/placement.cjs --log-level=warning
esbuild binaural.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/binaural.cjs --log-level=warning
esbuild playground.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/playground.cjs --log-level=warning
esbuild playgroundengine.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/playgroundengine.cjs --log-level=warning
for tc in timecodewwv timecodelf timecodepm timecodeblock playgroundtools playgrounddsc playgroundimage playgroundwefax playgroundsstv playgroundmfsk playgroundsched; do
    esbuild "$tc.entry.js" --bundle --format=cjs --platform=node \
        --outfile=".build/$tc.cjs" --log-level=warning
done
esbuild playgroundclock.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/playgroundclock.cjs --log-level=warning
esbuild playgroundserial.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/playgroundserial.cjs --log-level=warning
esbuild playgroundui.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/playgroundui.cjs --log-level=warning
# The playground's worker exactly as build.sh ships it, for the test that loads
# it in a real worker thread.
esbuild ../src/playground/worker.entry.js --bundle --format=iife --target=es2020 \
    --outfile=.build/playground-worker.js --log-level=warning
esbuild wavlossless.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/wavlossless.cjs --log-level=warning
esbuild ../src/lib/backoff.js --bundle --format=cjs --platform=node \
    --outfile=.build/backoff.cjs --log-level=warning
esbuild ../src/lib/connectFailure.js --bundle --format=cjs --platform=node \
    --outfile=.build/connectfailure.cjs --log-level=warning
esbuild ../src/radio/session.js --bundle --format=cjs --platform=node \
    --outfile=.build/sessionid.cjs --log-level=warning
esbuild humancheck.entry.js --bundle --format=cjs --platform=node \
    --jsx=transform --jsx-factory=React.createElement --jsx-fragment=React.Fragment \
    --outfile=.build/humancheck.cjs --log-level=warning
esbuild ../src/lib/eventLog.js --bundle --format=cjs --platform=node \
    --outfile=.build/eventlog.cjs --log-level=warning
esbuild ../src/lib/lightning.js --bundle --format=cjs --platform=node \
    --outfile=.build/lightning.cjs --log-level=warning
esbuild lightningstream.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/lightningstream.cjs --log-level=warning
esbuild ntptime.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/ntptime.cjs --log-level=warning
esbuild ../src/lib/packet.js --bundle --format=cjs --platform=node \
    --outfile=.build/packet.cjs --log-level=warning
esbuild ../src/lib/packetMarkers.js --bundle --format=cjs --platform=node \
    --outfile=.build/packetmarkers.cjs --log-level=warning
esbuild ../src/lib/doppler.js --bundle --format=cjs --platform=node \
    --outfile=.build/doppler.cjs --log-level=warning
esbuild ../src/lib/freqRef.js --bundle --format=cjs --platform=node \
    --outfile=.build/freqref.cjs --log-level=warning
esbuild ../src/lib/navtexCodes.js --bundle --format=cjs --platform=node \
    --outfile=.build/navtexcodes.cjs --log-level=warning
esbuild ../src/lib/navtexAddon.js --bundle --format=cjs --platform=node \
    --outfile=.build/navtexaddon.cjs --log-level=warning
# wefaxaddon, not wefax: the WEFAX decoder extension's image.js already builds to
# .build/wefax.cjs, and one of the two would have silently overwritten the other.
esbuild ../src/lib/wefax.js --bundle --format=cjs --platform=node \
    --outfile=.build/wefaxaddon.cjs --log-level=warning
esbuild ../src/lib/voiceSkimmer.js --bundle --format=cjs --platform=node \
    --outfile=.build/voiceskimmer.cjs --log-level=warning
esbuild ../src/lib/dxclusterSession.js --bundle --format=cjs --platform=node \
    --outfile=.build/dxsession.cjs --log-level=warning
esbuild ../src/lib/dockFocus.js --bundle --format=cjs --platform=node \
    --outfile=.build/dockfocus.cjs --log-level=warning
esbuild ../src/lib/freqEntry.js --bundle --format=cjs --platform=node \
    --outfile=.build/freqentry.cjs --log-level=warning
esbuild ../src/lib/topClock.js --bundle --format=cjs --platform=node \
    --outfile=.build/topclock.cjs --log-level=warning
esbuild ../src/lib/sessionClock.js --bundle --format=cjs --platform=node \
    --outfile=.build/sessionclock.cjs --log-level=warning
esbuild notifications.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/notifications.cjs --log-level=warning
esbuild ../src/lib/tuneLock.js --bundle --format=cjs --platform=node \
    --outfile=.build/tunelock.cjs --log-level=warning
esbuild mentions.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/mentions.cjs --log-level=warning
esbuild notices.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/hardwarenotices.cjs --log-level=warning
esbuild ../src/lib/hoverTip.js --bundle --format=cjs --platform=node \
    --outfile=.build/hovertip.cjs --log-level=warning
esbuild ../src/lib/spectrumTrace.js --bundle --format=cjs --platform=node \
    --outfile=.build/spectrumtrace.cjs --log-level=warning
esbuild ../src/lib/spectrumStats.js --bundle --format=cjs --platform=node \
    --outfile=.build/spectrumstats.cjs --log-level=warning
esbuild ../src/lib/spectrumPeaks.js --bundle --format=cjs --platform=node \
    --outfile=.build/spectrumpeaks.cjs --log-level=warning
esbuild ../src/lib/peakHold.js --bundle --format=cjs --platform=node \
    --outfile=.build/peakhold.cjs --log-level=warning
esbuild ../src/lib/share.js --bundle --format=cjs --platform=node \
    --outfile=.build/share.cjs --log-level=warning
esbuild ../src/lib/appLinks.js --bundle --format=cjs --platform=node \
    --outfile=.build/applinks.cjs --log-level=warning
esbuild ../src/lib/uiColors.js --bundle --format=cjs --platform=node \
    --outfile=.build/uicolors.cjs --log-level=warning
esbuild ../src/lib/games/ttt.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-ttt.cjs --log-level=warning
esbuild ../src/lib/games/minesweeper.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-minesweeper.cjs --log-level=warning
esbuild ../src/lib/games/puzzle15.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-puzzle15.cjs --log-level=warning
esbuild ../src/lib/games/memory.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-memory.cjs --log-level=warning
esbuild ../src/lib/games/connect4.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-connect4.cjs --log-level=warning
esbuild ../src/lib/games/sudoku.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-sudoku.cjs --log-level=warning
esbuild ../src/lib/games/lightsout.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-lightsout.cjs --log-level=warning
esbuild ../src/lib/games/mastermind.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-mastermind.cjs --log-level=warning
esbuild ../src/lib/games/quiz.js --bundle --format=cjs --platform=node \
    --outfile=.build/game-quiz.cjs --log-level=warning
esbuild ../src/lib/worldMap.js --bundle --format=cjs --platform=node \
    --outfile=.build/worldmap.cjs --log-level=warning
# One bundle for leafletBase and the worldMap cache it draws from: built
# separately, the test would reset a second copy of that module and prove
# nothing. See leafletbase.entry.js.
esbuild leafletbase.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/leafletbase.cjs --log-level=warning
esbuild ../src/lib/hfdl.js --bundle --format=cjs --platform=node \
    --outfile=.build/hfdl.cjs --log-level=warning
esbuild ../src/lib/ndb.js --bundle --format=cjs --platform=node \
    --outfile=.build/ndb.cjs --log-level=warning
# morsecode, not morse: the CW decoder extension's frames.js already builds to
# .build/morse.cjs, and one of the two would have silently overwritten the other.
esbuild ../src/lib/morse.js --bundle --format=cjs --platform=node \
    --outfile=.build/morsecode.cjs --log-level=warning
esbuild ../src/lib/callsignAnnounce.js --bundle --format=cjs --platform=node \
    --outfile=.build/callannounce.cjs --log-level=warning
esbuild ../src/lib/markers.js --bundle --format=cjs --platform=node \
    --outfile=.build/markers.cjs --log-level=warning
esbuild ../src/lib/audioBand.js --bundle --format=cjs --platform=node \
    --outfile=.build/audioband.cjs --log-level=warning
esbuild ../src/lib/audioSinks.js --bundle --format=cjs --platform=node \
    --outfile=.build/audiosinks.cjs --log-level=warning
esbuild ../src/radio/audio-filters.js --bundle --format=cjs --platform=node \
    --outfile=.build/audiofilters.cjs --log-level=warning
esbuild ../src/lib/eqLevels.js --bundle --format=cjs --platform=node \
    --outfile=.build/eqlevels.cjs --log-level=warning
esbuild ../src/lib/recorder.js --bundle --format=cjs --platform=node \
    --outfile=.build/recorder.cjs --log-level=warning
esbuild ../src/lib/zoom.js --bundle --format=cjs --platform=node \
    --outfile=.build/zoom.cjs --log-level=warning
esbuild ../src/lib/panPacing.js --bundle --format=cjs --platform=node \
    --outfile=.build/panpacing.cjs --log-level=warning
esbuild ../src/lib/wake.js --bundle --format=cjs --platform=node \
    --outfile=.build/wake.cjs --log-level=warning
esbuild ../src/lib/serverFeeds.js --bundle --format=cjs --platform=node \
    --outfile=.build/serverfeeds.cjs --log-level=warning
esbuild voiceconfirmed.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/voiceconfirmed.cjs --log-level=warning
esbuild ../src/lib/ranking.js --bundle --format=cjs --platform=node \
    --outfile=.build/ranking.cjs --log-level=warning
esbuild ../src/lib/dss.js --bundle --format=cjs --platform=node \
    --outfile=.build/dss.cjs --log-level=warning
esbuild ../src/lib/samFallback.js --bundle --format=cjs --platform=node \
    --outfile=.build/samfallback.cjs --log-level=warning
esbuild ../src/lib/bands.js --bundle --format=cjs --platform=node \
    --outfile=.build/bands.cjs --log-level=warning
esbuild ../src/lib/vfos.js --bundle --format=cjs --platform=node \
    --outfile=.build/vfos.cjs --log-level=warning
esbuild ../src/lib/vfoPan.js --bundle --format=cjs --platform=node \
    --outfile=.build/vfopan.cjs --log-level=warning
esbuild ../src/radio/squelchState.js --bundle --format=cjs --platform=node \
    --outfile=.build/squelchstate.cjs --log-level=warning
esbuild audiovfo.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/audiovfo.cjs --log-level=warning
esbuild subreceivers.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/subreceivers.cjs --log-level=warning
esbuild spectrumtiles.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/spectrumtiles.cjs --log-level=warning
esbuild vfowatch.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/vfowatch.cjs --log-level=warning
esbuild vfolistenui.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/vfolistenui.cjs --log-level=warning
esbuild ../src/lib/needle.js --bundle --format=cjs --platform=node \
    --outfile=.build/needle.cjs --log-level=warning
esbuild ../src/lib/listeners.js --bundle --format=cjs --platform=node \
    --outfile=.build/listeners.cjs --log-level=warning
esbuild listenerbands.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/listenerbands.cjs --log-level=warning
esbuild ../src/radio/idle.js --bundle --format=cjs --platform=node \
    --outfile=.build/idle.cjs --log-level=warning
esbuild ../src/lib/myip.js --bundle --format=cjs --platform=node \
    --outfile=.build/myip.cjs --log-level=warning
esbuild ../src/lib/voiceActivity.js --bundle --format=cjs --platform=node \
    --outfile=.build/voice.cjs --log-level=warning
esbuild ../src/lib/spaceWeather.js --bundle --format=cjs --platform=node \
    --outfile=.build/spaceweather.cjs --log-level=warning
esbuild ../src/compat/legacyBridge.js --bundle --format=cjs --platform=node \
    --outfile=.build/compat.cjs --log-level=warning
esbuild ../src/lib/callsign.js --bundle --format=cjs --platform=node \
    --outfile=.build/callsign.cjs --log-level=warning
esbuild ../src/lib/spots.js --bundle --format=cjs --platform=node \
    --outfile=.build/spots.cjs --log-level=warning
esbuild spotstore.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/spotstore.cjs --log-level=warning
esbuild ../src/controls/functions.js --bundle --format=cjs --platform=node \
    --outfile=.build/functions.cjs --log-level=warning
esbuild ../src/controls/mappings.js --bundle --format=cjs --platform=node \
    --outfile=.build/mappings.cjs --log-level=warning
esbuild ../src/controls/flexcontrol.js --bundle --format=cjs --platform=node \
    --outfile=.build/flexcontrol.cjs --log-level=warning
esbuild ../src/controls/webmidi.js --bundle --format=cjs --platform=node \
    --outfile=.build/webmidi.cjs --log-level=warning
esbuild rc28.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/rc28.cjs --log-level=warning
esbuild tm2.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/tm2.cjs --log-level=warning
esbuild ecoder.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/ecoder.cjs --log-level=warning
esbuild dial.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/dial.cjs --log-level=warning
esbuild gamepad.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/gamepad.cjs --log-level=warning
esbuild gamepadpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/gamepadpanel.cjs --log-level=warning
esbuild tm2panel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/tm2panel.cjs --log-level=warning
esbuild ecoderpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/ecoderpanel.cjs --log-level=warning
esbuild radiocontrolpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/radiocontrolpanel.cjs --log-level=warning
esbuild ../src/controls/hardware.js --bundle --format=cjs --platform=node \
    --outfile=.build/hardware.cjs --log-level=warning
esbuild ../src/controls/radiosync.js --bundle --format=cjs --platform=node \
    --outfile=.build/radiosync.cjs --log-level=warning
esbuild ../src/radio/dxcluster-connection.js --bundle --format=cjs --platform=node \
    --outfile=.build/dxcluster.cjs --log-level=warning
esbuild dxcluster.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/dxclustertest.cjs --log-level=warning
esbuild ../src/lib/chatIgnore.js --bundle --format=cjs --platform=node \
    --outfile=.build/chatignore.cjs --log-level=warning
esbuild ../src/lib/chatName.js --bundle --format=cjs --platform=node \
    --outfile=.build/chatname.cjs --log-level=warning
esbuild chatmod.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/chatmod.cjs --log-level=warning
esbuild chatpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/chatpanel.cjs --log-level=warning
esbuild ../src/lib/hostPanels.js --bundle --format=cjs --platform=node \
    --outfile=.build/hostpanels.cjs --log-level=warning
esbuild ../src/lib/barrelMarks.js --bundle --format=cjs --platform=node \
    --outfile=.build/barrelmarks.cjs --log-level=warning
esbuild ../src/lib/wheelStep.js --bundle --format=cjs --platform=node \
    --outfile=.build/wheelstep.cjs --log-level=warning
esbuild maxfps.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/displaycontext.cjs --log-level=warning
esbuild ../src/extensions/protocol.js --bundle --format=cjs --platform=node \
    --outfile=.build/extprotocol.cjs --log-level=warning
esbuild ../src/extensions/frequencies.js --bundle --format=cjs --platform=node \
    --outfile=.build/extfreq.cjs --log-level=warning
esbuild ../src/extensions/ft8/messages.js --bundle --format=cjs --platform=node \
    --outfile=.build/ft8messages.cjs --log-level=warning
esbuild ../src/extensions/ft8/spectrum.js --bundle --format=cjs --platform=node \
    --outfile=.build/ft8spectrum.cjs --log-level=warning
esbuild ../src/extensions/teleprinter.js --bundle --format=cjs --platform=node \
    --outfile=.build/teleprinter.cjs --log-level=warning
esbuild ../src/extensions/toneSpectrum.js --bundle --format=cjs --platform=node \
    --outfile=.build/tonespectrum.cjs --log-level=warning
esbuild ../src/extensions/fsk/presets.js --bundle --format=cjs --platform=node \
    --outfile=.build/fskpresets.cjs --log-level=warning
esbuild ../src/extensions/navtex/messages.js --bundle --format=cjs --platform=node \
    --outfile=.build/navtex.cjs --log-level=warning
esbuild olivia.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/olivia.cjs --log-level=warning
esbuild ../src/extensions/morse/frames.js --bundle --format=cjs --platform=node \
    --outfile=.build/morse.cjs --log-level=warning
esbuild ../src/extensions/morse/words.js --bundle --format=cjs --platform=node \
    --outfile=.build/morsewords.cjs --log-level=warning
esbuild ../src/extensions/wefax/image.js --bundle --format=cjs --platform=node \
    --outfile=.build/wefax.cjs --log-level=warning
esbuild ../src/lib/markerNav.js --bundle --format=cjs --platform=node \
    --outfile=.build/markernav.cjs --log-level=warning
esbuild ../src/lib/markerNavSettings.js --bundle --format=cjs --platform=node \
    --outfile=.build/markernavsettings.cjs --log-level=warning
esbuild ../src/lib/operatorPhoto.js --bundle --format=cjs --platform=node \
    --outfile=.build/operatorphoto.cjs --log-level=warning
esbuild ../src/lib/bookmarkGroups.js --bundle --format=cjs --platform=node \
    --outfile=.build/bookmarkgroups.cjs --log-level=warning
esbuild ../src/lib/announce.js --bundle --format=cjs --platform=node \
    --outfile=.build/announce.cjs --log-level=warning
esbuild ../src/lib/pagesMenu.js --bundle --format=cjs --platform=node \
    --outfile=.build/pagesmenu.cjs --log-level=warning
esbuild ../src/controls/radioProviders.js --bundle --format=cjs --platform=node \
    --outfile=.build/radioproviders.cjs --log-level=warning
esbuild ../src/controls/surfaces.js --bundle --format=cjs --platform=node \
    --outfile=.build/surfaces.cjs --log-level=warning
esbuild iqvfo.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/iqvfo.cjs --log-level=warning
esbuild surfaceiq.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/surfaceiq.cjs --log-level=warning
esbuild ../src/lib/svgMarkup.js --bundle --format=cjs --platform=node \
    --outfile=.build/svgmarkup.cjs --log-level=warning
esbuild ../src/lib/shortcuts.js --bundle --format=cjs --platform=node \
    --outfile=.build/shortcuts.cjs --log-level=warning
esbuild ../src/lib/backup.js --bundle --format=cjs --platform=node \
    --outfile=.build/backup.cjs --log-level=warning
esbuild ../src/lib/radioSettings.js --bundle --format=cjs --platform=node \
    --outfile=.build/radiosettings.cjs --log-level=warning
esbuild ../src/lib/dxclusterTerminal.js --bundle --format=cjs --platform=node \
    --outfile=.build/dxterminal.cjs --log-level=warning
esbuild ../src/lib/sstv.js --bundle --format=cjs --platform=node \
    --outfile=.build/sstvaddon.cjs --log-level=warning
esbuild ../src/bridge/protocol.js --bundle --format=cjs --platform=node \
    --outfile=.build/bridgeprotocol.cjs --log-level=warning
esbuild ../src/bridge/host.js --bundle --format=cjs --platform=node \
    --outfile=.build/bridgehost.cjs --log-level=warning
esbuild ../src/bridge/client.js --bundle --format=cjs --platform=node \
    --outfile=.build/bridgeclient.cjs --log-level=warning
# With the VFO store the commands write to, so a test can see where they put it.
esbuild --bundle --format=cjs --platform=node --log-level=warning \
    --outfile=.build/bridgecommands.cjs <<'JS'
export * from '../src/bridge/commands.js';
export { getVfos } from '../src/lib/vfos.js';
JS
# Snapshots, bundled with the constants they read the receiver's tuning range out of.
# constants.js holds MIN_FREQ/MAX_FREQ as *live* bindings that applyTuningRange rewrites
# when /api/description lands; bundling it separately would give the tests a second copy
# that the snapshots never read, so a test adopting a 60 MHz range would pass while
# proving nothing.
cat > .build/snapshots-entry.js <<'SNAPENTRY'
export * from '../../src/bridge/snapshots.js';
export * from '../../src/radio/constants.js';
SNAPENTRY
esbuild .build/snapshots-entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/bridgesnapshots.cjs --log-level=warning
esbuild ../src/radio/media/metadata.js --bundle --format=cjs --platform=node \
    --outfile=.build/mediametadata.cjs --log-level=warning
esbuild ../src/radio/media/support.js --bundle --format=cjs --platform=node \
    --outfile=.build/mediasupport.cjs --log-level=warning
esbuild ../src/radio/media/lookup.js --bundle --format=cjs --platform=node \
    --outfile=.build/medialookup.cjs --log-level=warning
esbuild mediastream.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/mediastream.cjs --log-level=warning
esbuild ../src/lib/cardArt.js --bundle --format=cjs --platform=node \
    --outfile=.build/cardart.cjs --log-level=warning
esbuild ../src/lib/fitOnScreen.js --bundle --format=cjs --platform=node \
    --outfile=.build/fitonscreen.cjs --log-level=warning
esbuild ../src/lib/keyboardReveal.js --bundle --format=cjs --platform=node \
    --outfile=.build/keyboardreveal.cjs --log-level=warning
esbuild ../src/lib/rollingChart.js --bundle --format=cjs --platform=node \
    --outfile=.build/rollingchart.cjs --log-level=warning
esbuild ../src/lib/roomFor.js --bundle --format=cjs --platform=node \
    --outfile=.build/roomfor.cjs --log-level=warning
esbuild ../src/lib/fitScale.js --bundle --format=cjs --platform=node \
    --outfile=.build/fitscale.cjs --log-level=warning
esbuild ../src/lib/panelScale.js --bundle --format=cjs --platform=node \
    --outfile=.build/panelscale.cjs --log-level=warning
esbuild ../src/lib/headerRoom.js --bundle --format=cjs --platform=node \
    --outfile=.build/headerroom.cjs --log-level=warning
esbuild ../src/lib/dockSize.js --bundle --format=cjs --platform=node \
    --outfile=.build/docksize.cjs --log-level=warning
esbuild ../src/lib/edgeHit.js --bundle --format=cjs --platform=node \
    --outfile=.build/edgehit.cjs --log-level=warning
esbuild ../src/lib/haptics.js --bundle --format=cjs --platform=node \
    --outfile=.build/haptics.cjs --log-level=warning
esbuild ../src/lib/appHeight.js --bundle --format=cjs --platform=node \
    --outfile=.build/appheight.cjs --log-level=warning
esbuild ../src/lib/barrel.js --bundle --format=cjs --platform=node \
    --outfile=.build/barrel.cjs --log-level=warning
esbuild ../src/lib/focusNav.js --bundle --format=cjs --platform=node \
    --outfile=.build/focusnav.cjs --log-level=warning
esbuild ../src/lib/padNav.js --bundle --format=cjs --platform=node \
    --outfile=.build/padnav.cjs --log-level=warning
esbuild barrelflip.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/barrelflip.cjs --log-level=warning
esbuild ../src/lib/paging.js --bundle --format=cjs --platform=node \
    --outfile=.build/paging.cjs --log-level=warning
esbuild ../src/lib/localBookmarks.js --bundle --format=cjs --platform=node \
    --outfile=.build/localbookmarks.cjs --log-level=warning
esbuild ../src/lib/bookmarkTune.js --bundle --format=cjs --platform=node \
    --outfile=.build/bookmarktune.cjs --log-level=warning
esbuild ../src/lib/panelDrag.js --bundle --format=cjs --platform=node \
    --outfile=.build/paneldrag.cjs --log-level=warning
esbuild ../src/lib/chatFollow.js --bundle --format=cjs --platform=node \
    --outfile=.build/chatfollow.cjs --log-level=warning
esbuild ../src/lib/sheetGesture.js --bundle --format=cjs --platform=node \
    --outfile=.build/sheetgesture.cjs --log-level=warning
esbuild ../src/lib/visibilityPause.js --bundle --format=cjs --platform=node \
    --outfile=.build/visibilitypause.cjs --log-level=warning
esbuild ../src/lib/bandConditions.js --bundle --format=cjs --platform=node \
    --outfile=.build/bandconditions.cjs --log-level=warning
esbuild bandnoise.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/bandnoise.cjs --log-level=warning
esbuild noisetrend.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/noisetrend.cjs --log-level=warning
esbuild bandstats.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/bandstats.cjs --log-level=warning
esbuild vfospanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/vfospanel.cjs --log-level=warning
esbuild ../src/lib/scanner.js --bundle --format=cjs --platform=node \
    --outfile=.build/scanner.cjs --log-level=warning
esbuild ../src/lib/scannerSettings.js --bundle --format=cjs --platform=node \
    --outfile=.build/scannersettings.cjs --log-level=warning
esbuild scannerpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/scannerpanel.cjs --log-level=warning
esbuild dispatch.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/dispatch.cjs --log-level=warning
esbuild layout.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/layout.cjs --log-level=warning
esbuild custompanels.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/custompanels.cjs --log-level=warning
esbuild snow.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/snow.cjs --log-level=warning
esbuild controlbar.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/controlbar.cjs --log-level=warning
esbuild widgets.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/widgets.cjs --log-level=warning
esbuild layoutpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/layoutpanel.cjs --log-level=warning
esbuild dockpin.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/dockpin.cjs --log-level=warning
esbuild filterreset.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/filterreset.cjs --log-level=warning
esbuild tunestep.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/tunestep.cjs --log-level=warning
esbuild holdpress.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/holdpress.cjs --log-level=warning
esbuild signalmeters.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/signalmeters.cjs --log-level=warning
esbuild inview.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/inview.cjs --log-level=warning
esbuild padiq.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/padiq.cjs --log-level=warning
esbuild panelhost.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/panelhost.cjs --log-level=warning
esbuild floatdrag.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/floatdrag.cjs --log-level=warning
esbuild ../src/lib/weather.js --bundle --format=cjs --platform=node \
    --outfile=.build/weather.cjs --log-level=warning
esbuild ../src/lib/audioWaterfall.js --bundle --format=cjs --platform=node \
    --outfile=.build/audiowaterfall.cjs --log-level=warning
esbuild ../src/lib/news.js --bundle --format=cjs --platform=node \
    --outfile=.build/news.cjs --log-level=warning
esbuild ../src/lib/clocks.js --bundle --format=cjs --platform=node \
    --outfile=.build/clocks.cjs --log-level=warning
esbuild ../src/lib/topFreq.js --bundle --format=cjs --platform=node \
    --outfile=.build/topfreq.cjs --log-level=warning
esbuild ../src/extensions/qrss/dsp.js --bundle --format=cjs --platform=node \
    --outfile=.build/qrssdsp.cjs --log-level=warning
esbuild ../src/extensions/freedv/reporter.js --bundle --format=cjs --platform=node \
    --outfile=.build/freedv.cjs --log-level=warning
esbuild ../src/extensions/sstv/frames.js --bundle --format=cjs --platform=node \
    --outfile=.build/sstv.cjs --log-level=warning
esbuild ../src/extensions/soundmodem/frames.js --bundle --format=cjs --platform=node \
    --outfile=.build/soundmodem.cjs --log-level=warning
esbuild ../src/extensions/soundmodem/ax25.js --bundle --format=cjs --platform=node \
    --outfile=.build/ax25.cjs --log-level=warning
esbuild ../src/extensions/soundmodem/waterfall.js --bundle --format=cjs --platform=node \
    --outfile=.build/smwaterfall.cjs --log-level=warning
esbuild ../src/lib/timeConstant.js --bundle --format=cjs --platform=node \
    --outfile=.build/timeconstant.cjs --log-level=warning
esbuild ../src/radio/audio-player.js --bundle --format=cjs --platform=node \
    --outfile=.build/audioplayer.cjs --log-level=warning
esbuild ../src/lib/nr.js --bundle --format=cjs --platform=node \
    --outfile=.build/nr.cjs --log-level=warning
esbuild ../src/lib/nr2.js --bundle --format=cjs --platform=node \
    --outfile=.build/nr2.cjs --log-level=warning
esbuild ../src/lib/noiseBlanker.js --bundle --format=cjs --platform=node \
    --outfile=.build/noiseblanker.cjs --log-level=warning
esbuild ../src/lib/waterfallRing.js --bundle --format=cjs --platform=node \
    --outfile=.build/waterfallring.cjs --log-level=warning
esbuild ../src/lib/waterfallTimes.js --bundle --format=cjs --platform=node \
    --outfile=.build/waterfalltimes.cjs --log-level=warning
esbuild ../src/extensions/whisper/frames.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisper.cjs --log-level=warning
esbuild ../src/extensions/whisper/speech.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisperspeech.cjs --log-level=warning
esbuild ../src/extensions/whisper/languages.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisperlang.cjs --log-level=warning
esbuild ../src/extensions/whisper/localSegments.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisperlocalsegments.cjs --log-level=warning
esbuild ../src/extensions/whisper/local.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisperlocal.cjs --log-level=warning
esbuild ../src/extensions/whisper/pcm.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisperpcm.cjs --log-level=warning
esbuild whisperengines.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisperengines.cjs --log-level=warning
esbuild ../src/extensions/whisper/translate.js --bundle --format=cjs --platform=node \
    --outfile=.build/whispertranslate.cjs --log-level=warning
esbuild whisperpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisperpanel.cjs --log-level=warning
esbuild whisperwasm.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/whisperwasm.cjs --log-level=warning
esbuild audioclass.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/audioclass.cjs --log-level=warning
esbuild hamnoise.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/hamnoise.cjs --log-level=warning
# The CW graph's decoder (cwnn.test.mjs): its reading of the network's output,
# its worker (left importing /v2/cwnn/cwnn.mjs; the test points that at the
# committed file) and the graph opener that feeds it audio.
esbuild ../src/compat/cwGraphDecoder/reading.js --bundle --format=cjs --platform=node \
    --outfile=.build/cwreading.cjs --log-level=warning
esbuild ../src/compat/cwGraphDecoder/worker.entry.js --bundle --format=esm --platform=neutral \
    '--external:/v2/cwnn/*' --outfile=.build/cwnn-worker.mjs --log-level=warning
esbuild ../src/compat/cwGraph.js --bundle --format=cjs --platform=node \
    --outfile=.build/cwgraph.cjs --log-level=warning
esbuild ../src/extensions/whisper/wasm/worker.entry.js --bundle --format=iife \
    --outfile=.build/whisper-worker.js --log-level=warning
esbuild ../src/lib/measure.js --bundle --format=cjs --platform=node \
    --outfile=.build/measure.cjs --log-level=warning
esbuild ../src/lib/measureTool.js --bundle --format=cjs --platform=node \
    --outfile=.build/measuretool.cjs --log-level=warning
esbuild measurepanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/measurepanel.cjs --log-level=warning
esbuild ../src/lib/timeshift.js --bundle --format=cjs --platform=node \
    --outfile=.build/timeshift.cjs --log-level=warning
esbuild timeshiftpanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/timeshiftpanel.cjs --log-level=warning
esbuild statspanel.entry.js --bundle --format=cjs --platform=node \
    --outfile=.build/statspanel.cjs --log-level=warning

node unresolved.js
node protocol.test.js
node modes.test.js
node pcmstream.test.js
node pcmv4.test.js
node pcmv4scaled.test.js
node pcmv4wasmwire.test.js
node marginclamp.test.js
node marginwire.test.js
node packetwire.test.js
node opusv4.test.js
node spectrumv2.test.js
node bandspectrumv2.test.js
node pcmcpu.test.js
node zoom.test.js
node panpacing.test.js
node wake.test.js
node serverfeeds.test.js
node voiceconfirmed.test.js
node ranking.test.js
node dss.test.js
node samfallback.test.js
node vfos.test.js
node vfolisten.test.js
node vfopan.test.js
node squelchstate.test.js
node audiovfo.test.js
node subreceivers.test.js
node spectrumtiles.test.js
node spectrumvfo.test.js
node vfowatch.test.js
node vfolistenui.test.js
node vfospanel.test.js
node scanner.test.js
node scannerpanel.test.js
node needle.test.js
node listeners.test.js
node listenerbands.test.js
node idle.test.js
node myip.test.js
node voice.test.js
node spaceweather.test.js
node callsign.test.js
node compat.test.js
node recorder.test.js
node controls.test.js
node rc28.test.js
node tm2.test.js
node ecoder.test.js
node dial.test.js
node gamepad.test.js
node gamepadpanel.test.js
node tm2panel.test.js
node ecoderpanel.test.js
node radiocontrolpanel.test.js
node spots.test.js
node spotstore.test.js
node spotspanel.test.js
node extensions.test.js
node fsk.test.js
node olivia.test.js
node navtex.test.js
node morse.test.js
node callannounce.test.js
node wefax.test.js
node qrss.test.js
node freedv.test.js
node sstv.test.js
node soundmodem.test.js
node whisper.test.js
node whisperlocal.test.js
node whisperengines.test.js
node whisperpanel.test.js
node whisperwasm.test.js
node audioclass.test.js
node hamnoise.test.js
node cwnn.test.mjs
node cwgraphtraces.test.js
node ../native/audioclass/test.js
node waterfall.test.js
node waterfalltimes.test.js
node waterfalltimes_timeshift.test.js
node timeconstant.test.js
node mediasession.test.js
node announce.test.js
node shortcuts.test.js
node backup.test.js
node radiosettings.test.js
node format.test.js
node clientnoise.test.js
node noisegraph.test.js
node eventlog.test.js
node sessionid.test.js
node humancheck.test.js
node connectfailure.test.js
node reconnect.test.js
node sockethealth.test.js
node dxcluster.test.js
node dxterminal.test.js
node dxsearch.test.js
node lastspot.test.js
node sstvaddon.test.js
node games.test.js
node uicolors.test.js
node share.test.js
node applinks.test.js
node spectrumstats.test.js
node spectrumpeaks.test.js
node peakhold.test.js
node audiosinks.test.js
node markernav.test.js
node markernavsettings.test.js
node medialookup.test.js
node mediastream.test.js
node cardart.test.js
node fitonscreen.test.js
node keyboardreveal.test.js
node rollingchart.test.js
node roomfor.test.js
node fitscale.test.js
node panelscale.test.js
node headerroom.test.js
node docksize.test.js
node edgehit.test.js
node haptics.test.js
node appheight.test.js
node barrel.test.js
node focusnav.test.js
node padnav.test.js
node barrelflip.test.js
node paging.test.js
node localbookmarks.test.js
node bookmarktune.test.js
node chatfollow.test.js
node sheetgesture.test.js
node visibilitypause.test.js
node bandconditions.test.js
node bandnoise.test.js
node noisetrend.test.js
node bandstats.test.js
node dispatch.test.js
node layout.test.js
node custompanels.test.js
node layoutpanel.test.js
node widgets.test.js
node controlbar.test.js
node snow.test.js
node dockpin.test.js
node filterreset.test.js
node tunestep.test.js
node holdpress.test.js
node signalmeters.test.js
node inview.test.js
node padiq.test.js
node panelhost.test.js
node floatdrag.test.js
node panelgate.test.js
node weather.test.js
node radiosync.test.js
node audiowaterfall.test.js
node news.test.js
node clocks.test.js
node topfreq.test.js
node operatorphoto.test.js
node bookmarkgroups.test.js
node bridge.test.js
node bridgecommands.test.js
node bridgeclient.test.js
node spectrogram.test.js
node bandspectrum.test.js
node ifspectrum.test.js
node ifshape.test.js
node ifpanel.test.js
node startmap.test.js
node bandpanel.test.js
node audiostats.test.js
node scopepanel.test.js
node lightning.test.js
node lightningstream.test.js
node ntptime.test.js
node packet.test.js
node doppler.test.js
node freqref.test.js
node navtexaddon.test.js
node wefaxaddon.test.js
node voiceskimmer.test.js
node dxsession.test.js
node hfdl.test.js
node ndb.test.js
node dockfocus.test.js
node freqentry.test.js
node topclock.test.js
node sessionclock.test.js
node notifications.test.js
node tunelock.test.js
node mentions.test.js
node hardwarenotices.test.js
node spectrumtrace.test.js
node hookorder.test.js
node pagesmenu.test.js
node radioproviders.test.js
node surfaces.test.js
node surfaceiq.test.js
node iqvfo.test.js
node paneldrag.test.js
node svgmarkup.test.js
node chatname.test.js
node chatignore.test.js
node chatmod.test.js
node chatpanel.test.js
node hostpanels.test.js
node opnotice.test.js
node maxfps.test.js
node shell.test.js
node barrelmarks.test.js
node audioresume.test.js
node audiosubbus.test.js
node wheelstep.test.js
node iffit.test.js
node audiotint.test.js
node oliviapanel.test.js
node drmpanel.test.js
node hdradiopanel.test.js
node dxpeditions.test.js
node leafletbase.test.js
node ncdxf.test.js
node clockpanel.test.js
node iqdemod.test.js
node dspequiv.test.js
node sidebands.test.js
node binaural.test.js
node placement.test.js
node playground.test.js
node playgroundfilters.test.js
node playgroundviewers.test.js
node playgroundcontrols.test.js
node playgroundradio.test.js
node playgroundtiming.test.js
node playgroundmessages.test.js
node playgroundtemplates.test.js
node playgrounddigital.test.js
node playgroundengine.test.js
node playgroundfiles.test.js
node playgroundserial.test.js
node playgroundclock.test.js
node timecodewwv.test.js
node timecodelf.test.js
node timecodepm.test.js
node timecodeblock.test.js
node playgroundtools.test.js
node playgrounddsc.test.js
node playgroundimage.test.js
node playgroundwefax.test.js
node playgroundsstv.test.js
node playgroundmfsk.test.js
node playgroundsched.test.js
node playgroundui.test.js
node wavlossless.test.js
node tuningrange.test.js
node bandtune.test.js
node measure.test.js
node measurepanel.test.js
node timeshift.test.js
node timeshiftpanel.test.js
node statspanel.test.js
node othr.test.js
