import React, { useEffect, useRef } from './react.js';
import { RadioProvider, useRadio } from './radio/RadioContext.jsx';
import { DisplayProvider } from './display/DisplayContext.jsx';
import { LayoutProvider, useLayout } from './layout/LayoutContext.jsx';
import { useShellInForce, useWidgetSides } from './lib/useShell.js';
import Dock from './components/Dock.jsx';
import WidgetRail from './components/WidgetRail.jsx';
import WidgetLayer from './components/WidgetLayer.jsx';
import TopBar from './components/TopBar.jsx';
import SpectrumGrid from './components/SpectrumGrid.jsx';
import MobileShell from './components/MobileShell.jsx';
import FloatingLayer from './components/FloatingLayer.jsx';
import IdleWatch from './components/IdleWatch.jsx';
import IQConfirm from './components/IQConfirm.jsx';
import VisibilityWatch from './components/VisibilityWatch.jsx';
import AnnounceWatch from './components/AnnounceWatch.jsx';
import CallsignAnnounceWatch from './components/CallsignAnnounceWatch.jsx';
import Toasts from './components/Toasts.jsx';
import LockToast from './components/LockToast.jsx';
import NativeNotices from './components/NativeNotices.jsx';
import HardwareNoticeWatch from './components/HardwareNoticeWatch.jsx';
import AddonNoticeWatch from './components/AddonNoticeWatch.jsx';
import ShortcutWatch from './components/ShortcutWatch.jsx';
import HapticWatch from './components/HapticWatch.jsx';
import ControlWatch from './components/ControlWatch.jsx';
import TopFreqWatch from './components/TopFreqWatch.jsx';
import TuneStepWatch from './components/TuneStepWatch.jsx';
import StartOverlay from './components/StartOverlay.jsx';
import OperatorNotice from './components/OperatorNotice.jsx';
import { ChatProvider } from './chat/ChatContext.jsx';
import { ExtensionsProvider } from './extensions/ExtensionsContext.jsx';
import DXClusterWatch from './components/DXClusterWatch.jsx';
import MeasureWatch from './components/MeasureWatch.jsx';
import IQDemodWatch from './components/IQDemodWatch.jsx';
import SubReceiversWatch from './components/SubReceiversWatch.jsx';
import PlaygroundWatch from './components/PlaygroundWatch.jsx';
import RecorderFormatWatch from './components/RecorderFormatWatch.jsx';
import TimeshiftWatch from './components/TimeshiftWatch.jsx';
import AudioClassWatch from './components/AudioClassWatch.jsx';
import { MediaSessionProvider } from './radio/media/MediaSessionContext.jsx';
import LegacyBridge from './compat/LegacyBridge.jsx';
import BridgeHost from './bridge/BridgeHost.jsx';
import { useDisplay } from './display/DisplayContext.jsx';
import { subscribeSpots } from './lib/spotStore.js';
import { widgetMix } from './lib/widgets.js';

/**
 * The centre, which is also where a panel goes to become a floating window.
 *
 * The docks have taken a dragged panel from each other for a while — a header is
 * `draggable` and every dock body answers the drop. This is the third
 * destination, and the one people reach for first: pull a panel out onto the
 * map and let go.
 *
 * The drop point is where the window lands, rather than the cascade `movePanel`
 * seeds a first float with. Offset by a little so the title bar arrives under
 * the cursor instead of the window's top-left corner sitting on it, which reads
 * as the window having jumped down and right on release.
 */
function Centre({ widgets }) {
    const { movePanel, setFloat } = useLayout();
    const [over, setOver] = React.useState(false);

    const carrying = (e) => e.dataTransfer.types.includes('text/ubersdr-panel');

    return (
        <main
            className={`shell__center${over ? ' is-dropping' : ''}`}
            onDragOver={(e) => {
                if (!carrying(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setOver(true);
            }}
            onDragLeave={(e) => {
                // dragleave fires crossing between children too, and clearing
                // then flickers the outline off and on across the spectrum.
                if (e.currentTarget.contains(e.relatedTarget)) return;
                setOver(false);
            }}
            onDrop={(e) => {
                setOver(false);
                if (!carrying(e)) return;
                e.preventDefault();
                const id = e.dataTransfer.getData('text/ubersdr-panel');
                if (!id) return;
                const r = e.currentTarget.getBoundingClientRect();
                movePanel(id, 'float', null);
                setFloat(id, {
                    x: Math.max(0, e.clientX - r.left - GRAB_X),
                    y: Math.max(0, e.clientY - r.top - GRAB_Y),
                });
            }}
        >
            <SpectrumGrid />
            <FloatingLayer />
            {widgets && <WidgetLayer />}
        </main>
    );
}

// Where the cursor sits on the window it just dropped: a little in from the
// left, and on the title bar rather than above it.
const GRAB_X = 60;
const GRAB_Y = 12;

// The docks, each as itself or as a rail of icons — the Display panel's setting.
//
// One tree with the edges swapped, rather than a shell for each: Centre has to
// keep its place in it, or changing the setting would remount the spectrum and
// throw the waterfall's history away.
function DesktopShell() {
    const sides = useWidgetSides();
    const edge = (side) => (sides[side] ? <WidgetRail side={side} /> : <Dock side={side} />);
    return (
        <div className="shell">
            <TopBar />
            <div className="shell__main">
                {edge('left')}
                <div className="shell__column">
                    <Centre widgets={widgetMix(sides) !== 'none'} />
                    {edge('bottom')}
                </div>
                {edge('right')}
            </div>
        </div>
    );
}

// Keeps the browser tab in step with the dial, in v1's format (app.js
// updatePageTitle): "<callsign> UberSDR - 14.175 MHz USB", with the callsign
// dropped until /api/description answers. Renders nothing.
function PageTitle() {
    const { tuning, serverInfo } = useRadio();

    useEffect(() => {
        const mhz = (tuning.frequency / 1000000).toFixed(3);
        const callsign = serverInfo && serverInfo.receiver && serverInfo.receiver.callsign;
        const prefix = callsign ? `${callsign} ` : '';
        document.title = `${prefix}UberSDR - ${mhz} MHz ${String(tuning.mode).toUpperCase()}`;
    }, [tuning.frequency, tuning.mode, serverInfo]);

    return null;
}

// Holds the DX and CW spot streams open for the whole session, rather than
// leaving them to whichever panel or marker layer happens to be showing.
//
// Both are low-rate — a busy cluster is a few spots a minute — so the traffic
// costs nothing, and subscribing once here means the marker toggles and the
// Spots tabs only decide what is *drawn*. Without it, turning a marker on would
// start from an empty list and stay blank until the next spot arrived, which on
// a quiet band is minutes of looking at nothing.
//
// Digital spots are deliberately not held: that feed can run to thousands an
// hour, so it is subscribed only while its tab is on screen.
function SpotStreams() {
    const { serverInfo, running } = useRadio();
    const dx = !!(serverInfo && serverInfo.dx_cluster);
    const cw = !!(serverInfo && serverInfo.cw_skimmer);

    // The socket needs a registered session, which only exists once the
    // receiver has been started.
    useEffect(() => {
        if (!running || !dx) return undefined;
        return subscribeSpots('dx', () => {});
    }, [running, dx]);

    useEffect(() => {
        if (!running || !cw) return undefined;
        return subscribeSpots('cw', () => {});
    }, [running, cw]);

    return null;
}

// The operator's default audio buffer, for anyone who has never set their own.
//
// v1 does this in ui-config.js: it seeds localStorage with `default_buffer`
// only when the key is absent, so the operator's value is a *default* and a
// listener's own choice always wins. Applied here rather than in either
// context, so the display settings and the signal path stay unaware of each
// other — the same reason PageTitle and SpotStreams live at this level.
function AudioDefaults() {
    const { audio, actions } = useRadio();
    const { server } = useDisplay();
    const done = useRef(false);

    useEffect(() => {
        if (done.current || audio.bufferFromUser) return;
        if (!server.loaded || server.bufferSec == null) return;
        done.current = true;
        actions.setBufferSec(server.bufferSec);
    }, [server.loaded, server.bufferSec, audio.bufferFromUser, actions]);

    return null;
}

// Which layout is drawn.
//
// The width still decides on a narrow screen — the docks do not fit and there
// is nothing to choose between. Above that the operator chooses, from the start
// overlay, the Display panel, or the apps' own settings page; never having
// chosen means the docks, as it always did — on everything but a television,
// where it means the simple layout.
//
// Subscribed rather than read once: the Display panel changes this while the
// receiver is running, and swapping shell is exactly the sort of change that
// must not need a reload to appear.
function Shell() {
    return useShellInForce() === 'minimal' ? <MobileShell /> : <DesktopShell />;
}

export default function App() {
    return (
        <DisplayProvider>
            <LayoutProvider>
                <RadioProvider>
                    <ChatProvider>
                        <ExtensionsProvider>
                            <MediaSessionProvider>
                                <PageTitle />
                                <AudioDefaults />
                                <IdleWatch />
                                {/* Beside IdleWatch and not part of it: one is
                                    about an operator who is here and idle, the
                                    other about a tab nobody is looking at. */}
                                <VisibilityWatch />
                                {/* Here for the same reason as the announcers
                                    below: the mode can be changed from half a
                                    dozen places, several of which are panels
                                    that unmount when collapsed. */}
                                <IQConfirm />
                                <AnnounceWatch />
                                {/* The other announcer: the receiver reads out its
                                    own tuning, this one reads out who a lookup
                                    found. Both here for the same reason — a panel
                                    that is collapsed is unmounted. */}
                                <CallsignAnnounceWatch />
                                {/* The toast layer. Here rather than in the
                                    Notifications panel because a panel is
                                    unmounted whenever its dock is collapsed, and
                                    notifications that only worked while their own
                                    panel was open would be no notifications at
                                    all. */}
                                <Toasts />
                                {/* And the tuning lock's own one-line toast,
                                    which is not a notification and deliberately
                                    does not go through that store — see
                                    lib/tuneLock.js. Here for the same reason
                                    everything else on this list is: the press it
                                    answers can come from a panel that is
                                    unmounted a moment later. */}
                                <LockToast />
                                {/* The same notifications, handed to the browser instead when
                                    the operator has asked for desktop ones — which is how a
                                    notification reaches somebody whose tab is hidden, the case
                                    a toast cannot serve at all. */}
                                <NativeNotices />
                                {/* Watches the rotator and the antenna switch for the
                                    two changes worth a notification, with or without
                                    their panels open. */}
                                <HardwareNoticeWatch />
                                {/* And the addon feeds that raise one: new
                                    callsigns from the voice skimmer, strikes from
                                    the lightning detector. Both ship off, so this
                                    holds nothing open until asked. */}
                                <AddonNoticeWatch />
                                <ShortcutWatch />
                                {/* One delegated listener gives every button
                                    in the app its haptic tap; the gestures on
                                    the spectrum fire their own. */}
                                <HapticWatch />
                                {/* Hardware control outlives its panels: a
                                    collapsed section is unmounted, and a knob
                                    that was tuning the receiver has to go on
                                    doing it. */}
                                <ControlWatch />
                                {/* The cluster session, for the same reason: the
                                    panel is collapsed most of the time, and a
                                    remembered callsign has to log in anyway. */}
                                <DXClusterWatch />
                                {/* The "most used" leaderboard counts minutes on
                                    a frequency, and a dock that is collapsed has
                                    unmounted the panel that used to do the
                                    counting — so the clock is here and the panel
                                    only draws what it finds. */}
                                <TopFreqWatch />
                                {/* The tuning step, put back to whatever it was
                                    last set to in the mode being switched into.
                                    Here because the mode can change from four
                                    panels, the keyboard, a bookmark, a control
                                    surface or the URL, and none of those panels
                                    is reliably mounted. */}
                                <TuneStepWatch />
                                {/* The Measure tool's engine. Here rather than
                                    in its panel for the same reason as the rest
                                    of this block, and one of its own: on a phone
                                    the panel sits in a sheet over the spectrum
                                    being measured, so a measurement that only
                                    ran while the panel was mounted would stop
                                    the moment you shut the sheet to look at the
                                    band. */}
                                <MeasureWatch />
                                {/* And the frontend demodulator's, for the
                                    same reason and one more: it holds the
                                    receiver in IQ and ducks its output, so a
                                    collapsed panel would leave both in place
                                    with nothing on screen to undo them. */}
                                <IQDemodWatch />
                                {/* And the VFOs listened to alongside the main
                                    receiver, which go on playing whether or not
                                    the VFO panel is open. */}
                                <SubReceiversWatch />
                                {/* And the playground's, which holds the
                                    receiver the same way from a window that
                                    can be closed. */}
                                <PlaygroundWatch />
                                {/* And the recorder's format, which decides
                                    what the stream has to be: WAV off an Opus
                                    stream is an uncompressed copy of a lossy
                                    signal, so choosing it raises the audio to
                                    lossless. Same placing, same reason — the
                                    choice outlives the panel that made it. */}
                                <RecorderFormatWatch />
                                {/* And the timeshift buffer's: whether it runs,
                                    and back to live on a retune. A replay must
                                    not outlive a collapsed panel's buttons. */}
                                <TimeshiftWatch />
                                {/* And the audio classifier's, which loads a
                                    model it should not reload each time the
                                    spectrum row that shows its badge is
                                    remounted. */}
                                <AudioClassWatch />
                                <StartOverlay />
                                {/* After the overlay, and drawn above it: the
                                    operator's notices appear the moment the page
                                    loads, which is while the front door is still
                                    on screen. The ones carrying a link are not
                                    drawn in the mobile clients — see
                                    noticeLinksAllowedByHost. */}
                                <OperatorNotice />
                                <LegacyBridge />
                                <BridgeHost />
                                <SpotStreams />
                                <Shell />
                            </MediaSessionProvider>
                        </ExtensionsProvider>
                    </ChatProvider>
                </RadioProvider>
            </LayoutProvider>
        </DisplayProvider>
    );
}
