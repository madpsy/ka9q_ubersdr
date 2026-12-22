// The panel registry.
//
// This is the extension point: add an entry and the panel appears in its dock,
// in the layout manager, and in the mobile sheets — no other file changes. The
// stored layout reconciles against this list on load, so shipping a new panel
// does not disturb a user's arrangement.
//
//   id           stable key; also the localStorage key for open/hidden state
//   title        header text
//   icon         element rendered in the header and the mobile tab bar
//   dock         'left' | 'right' | 'bottom' — where it lands by default
//   defaultOpen  false to ship collapsed
//   defaultHidden true to ship hidden (still listed in the layout manager)
//   fill         true if the body should stretch to the dock height
//   weight       share of the bottom dock's width, 1 being an equal share. Only
//                the starting point: dragging a splitter stores a weight of the
//                operator's own, which then wins.
//   Badge        optional component rendered in the header, for unread counts
//   defaultMinimal true to ship in the cut-down view. Only consulted where the
//                machine has no block of its own — `mobile` and `touch` say it
//                for themselves, and a phone starts every panel cut down
//                regardless. A default and never a preference: once someone has
//                toggled the header control their layout says so.
//   minimal      true when the panel has a minimal view. The header then shows
//                a toggle, and Component is called with `minimal` — the panel
//                itself decides what survives. That is all it takes to give any
//                panel one: set the flag, then honour the prop.
//                    export default function FooPanel({ minimal }) { … }
//                The choice is remembered per panel and applies wherever the
//                panel is drawn, docked or floating.
//   mobile       first-run defaults for a phone, where the same answer does not
//                suit both machines: { hidden, open }. `hidden` overrides
//                defaultHidden the first time a layout is built; `open` says
//                this panel's sheet is the one showing when the app opens.
//                Both are defaults and never preferences — once someone has
//                hidden or closed the panel their layout says so and this is
//                not consulted again. There is deliberately no minimal
//                override: every panel starts cut down on a phone.
//   touch        first-run defaults for a machine that has a touchscreen but is
//                not a handset — a convertible laptop, a tablet in a dock, a
//                touch monitor in a shack: { hidden, minimal, float }. Same
//                status as `mobile`: defaults for a layout being built, never
//                consulted again once one is stored. `float` opens the panel as
//                a window instead of putting it in a dock, and takes
//                { w, h, anchor }, the anchor being resolved against the
//                floating layer once it has measured — see FloatingLayer.
//   widget       optional { w, h }: the size it opens at where the docks are
//                drawn as widgets, for one that wants more than the ordinary
//                width or a height that is not its content's. See widgetSize in
//                lib/widgets.js.
//   float        optional { w, h, anchor }: the window it becomes when somebody
//                floats it, for a panel the ordinary square one does not suit.
//   fitHeight    a floating window whose height is always its content's: only the
//                width is dragged. See FloatingPanel.
//   ownRow       in the bottom dock, a line of its own above the row the others
//                share, as wide as the dock and as tall as its content. The dock
//                grows by it, so the others keep the height they had.
//   desktopOnly  never offered in the phone layout, whatever is stored — for a
//                panel that phones have another one in place of.
//   requires     optional (serverInfo, env) => bool; false hides the panel
//                entirely — see usePanelApplies() at the foot of this file.
//                A host can also hide any panel by id, without a predicate
//                here: see lib/hostPanels.js
//   Component    the panel body

import React, { useCallback, useEffect, useState } from '../react.js';
import Icon from '../components/icons.jsx';
import PanelIcon from '../components/panelIcons.jsx';
import { useRadio } from '../radio/RadioContext.jsx';
import { useExtensions } from '../extensions/ExtensionsContext.jsx';
import { hiddenByHost } from '../lib/hostPanels.js';
import { useShellInForce } from '../lib/useShell.js';
import { cachedPanels, onPanels, panelIds } from './custom/cache.js';
import { panelEntries } from './custom/manifest.js';
import CustomPanel from './custom/CustomPanel.jsx';

import MultipadPanel from './MultipadPanel.jsx';
import ReceiverPanel from './ReceiverPanel.jsx';
import ControlBarPanel from './ControlBarPanel.jsx';
import MarkerNavPanel from './MarkerNavPanel.jsx';
import ScannerPanel from './ScannerPanel.jsx';
import VfosPanel from './VfosPanel.jsx';
import BandsPanel from './BandsPanel.jsx';
import BookmarksPanel from './BookmarksPanel.jsx';
import LocalBookmarksPanel from './LocalBookmarksPanel.jsx';
import AudioPanel from './AudioPanel.jsx';
import AudioFiltersPanel from './AudioFiltersPanel.jsx';
import NoisePanel from './NoisePanel.jsx';
import MediaSessionPanel from './MediaSessionPanel.jsx';
import SignalPanel from './SignalPanel.jsx';
import AnnouncementsPanel from './AnnouncementsPanel.jsx';
import ShortcutsPanel from './ShortcutsPanel.jsx';
import DisplayPanel from './DisplayPanel.jsx';
import StatusPanel from './StatusPanel.jsx';
import StatsPanel from './StatsPanel.jsx';
import ListenersPanel from './ListenersPanel.jsx';
import LayoutPanel from './LayoutPanel.jsx';
import NotificationsPanel from './NotificationsPanel.jsx';
import GamesPanel from './GamesPanel.jsx';
import ScopePanel from './ScopePanel.jsx';
import LogPanel from './LogPanel.jsx';
import QuickBandsPanel from './QuickBandsPanel.jsx';
import BandStatsPanel from './BandStatsPanel.jsx';
import ChatPanel, { ChatBadge } from './ChatPanel.jsx';
import AddonsPanel, { addonList } from './AddonsPanel.jsx';
import RotatorPanel from './RotatorPanel.jsx';
import AntennaPanel from './AntennaPanel.jsx';
import RecorderPanel from './RecorderPanel.jsx';
import TimeshiftPanel, { TimeshiftBadge } from './TimeshiftPanel.jsx';
import VoiceActivityPanel from './VoiceActivityPanel.jsx';
import CallsignPanel from './CallsignPanel.jsx';
import RadioControlPanel from './RadioControlPanel.jsx';
import SDRControlPanel from './SDRControlPanel.jsx';
import SpotsPanel, { spotTabs } from './SpotsPanel.jsx';
import DXpeditionsPanel from './DXpeditionsPanel.jsx';
import NCDXFPanel from './NCDXFPanel.jsx';
import SpaceWeatherPanel from './SpaceWeatherPanel.jsx';
import RankingPanel from './RankingPanel.jsx';
import { rankingAvailable } from '../lib/ranking.js';
import { dxpeditionsPresent, onDXpeditions } from '../lib/dxpeditions.js';
import ExtensionsPanel from './ExtensionsPanel.jsx';
import BackupPanel from './BackupPanel.jsx';
import DXClusterPanel, { dxClusterAvailable } from './DXClusterPanel.jsx';
import WeatherPanel from './WeatherPanel.jsx';
import NewsPanel from './NewsPanel.jsx';
import ClocksPanel from './ClocksPanel.jsx';
import TopFreqPanel from './TopFreqPanel.jsx';
import SSTVPanel, { sstvAvailable } from './SSTVPanel.jsx';
import LightningPanel, { lightningAvailable } from './LightningPanel.jsx';
import TimePanel, { ntpAvailable } from './TimePanel.jsx';
import PacketPanel, { packetAvailable } from './PacketPanel.jsx';
import DopplerPanel, { dopplerAvailable } from './DopplerPanel.jsx';
import NavtexPanel, { navtexAvailable } from './NavtexPanel.jsx';
import WefaxPanel, { wefaxAvailable } from './WefaxPanel.jsx';
import VoiceSkimmerPanel, { voiceSkimmerAvailable } from './VoiceSkimmerPanel.jsx';
import HFDLPanel, { hfdlAvailable } from './HFDLPanel.jsx';
import NDBPanel, { ndbAvailable } from './NDBPanel.jsx';
import SpectrogramPanel, { spectrogramEnabled } from './SpectrogramPanel.jsx';
import BandSpectrumPanel from './BandSpectrumPanel.jsx';
import IFSpectrumPanel from './IFSpectrumPanel.jsx';
import IQPanel from './IQPanel.jsx';
import MeasurePanel from './MeasurePanel.jsx';

/**
 * Whether the host allows a chat panel at all.
 *
 * Declared by the host through `window.ubersdrDesktop.chat`, never sniffed, and
 * read the same way as the other host answers (see radio/media/support.js and
 * components/StartOverlay.jsx). Absent is yes: a page in a browser and the
 * desktop client carry on exactly as before, and only a host that says `false`
 * loses the panel — which today is both mobile clients, neither of which can
 * offer moderation for a channel belonging to somebody else's receiver.
 */
function chatAllowed() {
    try {
        return !(typeof window !== 'undefined' && window.ubersdrDesktop
            && window.ubersdrDesktop.chat === false);
    } catch (e) {
        return true;
    }
}

const BUILT_IN = [
    // First, and first is the point: on a phone this is the panel that opens
    // with the app, because it is the one that covers the whole of listening —
    // frequency, mode, zoom, filter width and squelch, in the height the dial
    // alone takes in the Receiver panel. Everything else on a handset is
    // something you go and get; this is already there.
    //
    // Hidden on a mouse-only desktop, where there is room for the real panels
    // and the pad would only be a smaller copy of them.
    //
    // Present on a *touchscreen* desktop, though, because there the argument
    // that put it on a phone applies again and the screen size never did: a
    // barrel exists because a fingertip cannot hit a 16 px arrow, and a
    // convertible laptop folded flat or a touch monitor in a shack has exactly
    // the same fingertip. Floating rather than docked, minimal, in the bottom
    // left — the pad is a thing you reach for with a hand that is already off
    // the keyboard, so it wants to be near the near edge and out of the way of
    // the spectrum, not occupying a column of the left dock. The size is the two
    // barrels and the frequency readout with nothing to scroll.
    //
    // Minimal: the two barrels, the squelch and the filter width — the controls
    // that exist here because they have no good small form anywhere else, plus
    // the two settings on this panel adjusted while listening rather than
    // beforehand. Like every panel it opens cut down on a phone; the mode
    // buttons, the bands and the view are one tap on the header away.
    {
        id: 'multipad',
        title: 'Multipad',
        icon: <Icon.Pad />,
        dock: 'left',
        defaultHidden: true,
        minimal: true,
        mobile: { hidden: false, open: true },
        touch: {
            hidden: false,
            minimal: true,
            // Wide enough for the head row whole: a ten-digit readout at 27 px
            // plus the step and mode pickers beside it. The height is that row,
            // the two barrels, the squelch *and the width*, with nothing to
            // scroll.
            //
            // Both sliders, and the height for them *stacked* even though a
            // window this wide draws them side by side: .pad__pair pairs them
            // from a 300 px pad, and 390 less the body's padding is 368, so the
            // seed opens paired and one row shorter than this. The extra row is
            // deliberate — a float can be dragged narrower, and crossing 300 px
            // restacks them. Seeding the paired height would make that drag scroll
            // the pad instead of resizing it, and 25 px of slack at the opening
            // size costs nothing.
            //
            // Each row has cost 25 px to add and each was left out of this figure
            // once: 188 missed the squelch, 213 missed the width. layout.test.js
            // sums the rows so a third omission cannot pass.
            float: { w: 390, h: 238, anchor: 'bottom-left' },
        },
        Component: MultipadPanel,
    },
    // Minimal: the dial, the mode buttons and the filter width — what you tune
    // with. The filter shift, the passband readout and AGC are settings you
    // reach for occasionally.
    //
    // ...and that is how it ships, because this is also the panel the left dock
    // opens pinned — see PIN_DEFAULT in layout/LayoutContext.jsx. A pinned panel
    // holds its room whatever else is scrolling, so the version that starts
    // pinned is the one that costs the dock the least. The rest of it is one
    // click on the header away, and that click is remembered.
    {
        id: 'receiver',
        title: 'Receiver',
        icon: <Icon.Radio />,
        dock: 'left',
        minimal: true,
        defaultMinimal: true,
        Component: ReceiverPanel,
    },
    // Directly under the Receiver, because it is the Receiver panel working on
    // its own: the dial stepping through the markers until the squelch opens on
    // one. What it steps between is the same list the Markers panel's prev/next
    // buttons use — voice activity, spots, bookmarks — so a scan visits exactly
    // what that panel would have walked you through by hand.
    //
    // Its own selection of kinds, though, and its own band switch: see
    // lib/scannerSettings.js. Voice only and the current band to start with,
    // which is the scan somebody who presses this without reading anything is
    // asking for.
    //
    // Minimal: the button, the note and the targets, without the two pickers —
    // a scan is set up once and then started and stopped. Which is also how it
    // ships, because the shipped settings are the ones most sessions want: voice,
    // on this band. The pickers are one click on the header away for the sessions
    // that want something else, and until then they are two rows spent on
    // answers nobody is going to change.
    {
        id: 'scanner',
        title: 'Scanner',
        icon: <Icon.Scan />,
        dock: 'left',
        minimal: true,
        defaultMinimal: true,
        Component: ScannerPanel,
    },
    // Under the Receiver and its scanner, and it is the Receiver panel's picture: the
    // few kHz around the dial, with the filter shaded on it. Where the main
    // waterfall says which part of the band you are in, this says where in the
    // *signal* you are — and the window is shaped like the mode, so AM straddles
    // the carrier while USB sits above it and LSB below.
    //
    // Free to run: it reads the frames the main display is already receiving
    // rather than opening anything of its own. See IFSpectrumPanel.
    //
    // Minimal: the picture alone. The view, span, levels and speed are chosen
    // and then watched, and the readout under the chart is what the ruler and
    // the Receiver panel above already say.
    //
    // Ships collapsed, and collapsed means idle: Section mounts a panel's body
    // only while its section is open, so a closed one has no frame subscription
    // and no draw loop. It is also a panel with a precondition — it needs the
    // main display zoomed in seven steps before it can say anything — and one
    // that opened already covered by its own "zoom in" notice would be teaching
    // that lesson to every session that never wanted it.
    {
        id: 'ifspectrum',
        title: 'IF Spectrum',
        icon: <Icon.Span />,
        widget: { w: 380 },
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: IFSpectrumPanel,
    },
    // Demodulating the quadrature stream in the browser, which is the one way
    // of listening on this receiver that does not go through the server's
    // demodulator — so the offset can sit anywhere in the 12 kHz without the
    // dial moving.
    //
    // Ships collapsed. It shipped open for a while, on the argument that a panel
    // nobody can find is a feature nobody has — this being the entry point to a
    // mode the interface otherwise only mentions in a warning dialog. That
    // argument was against the wrong thing: `hidden` is what makes a panel
    // unfindable, and collapsed is not hidden. A closed section still draws its
    // full header in the dock — icon, title, chevron — so this is a row reading
    // "IQ Demod" either way, and being open bought discoverability it already
    // had at the price of a dock column that has to hold everything else too.
    // Minimal is the operating controls without the gain or the AGC.
    {
        id: 'iqdemod',
        title: 'IQ Demod',
        icon: <PanelIcon.Constellation />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: IQPanel,
    },
    // The four VFOs, laid out. The Receiver panel's own row of A–D buttons is
    // the control; this is the view — four frequencies readable at once rather
    // than one at a time in a tooltip. Ships collapsed: most sessions use one
    // VFO and never think about the others.
    {
        id: 'vfos',
        title: 'VFOs',
        icon: <Icon.Layers />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: VfosPanel,
    },
    // Under the two of them, because it is about where the dial is: what
    // is on this frequency, and what is either side of it.
    // Minimal: the three markers and who is on this one, without the picker.
    {
        id: 'markernav',
        title: 'Markers',
        icon: <Icon.Pointer />,
        dock: 'left',
        minimal: true,
        Component: MarkerNavPanel,
    },
    // DX, digital and CW spots. One tab per feed the instance actually has, and
    // the panel is absent entirely when it has none — no empty slot explaining
    // that this receiver publishes no spots.
    {
        id: 'spots',
        title: 'Spots',
        icon: <Icon.Target />,
        widget: { w: 420, h: 520 },
        dock: 'left',
        // As with the callsign panel: `fill` only bites in the bottom dock, so
        // it stays declared for anyone who drags it there. The table is wide,
        // and a side dock is not, so this is a panel people will often float.
        fill: true,
        // Minimal: the spots, without the filter row, the UTC column or the CW
        // tab's Graph button. Once the filters are set they are set, and in a
        // side dock they cost more height than the list; the time is what Age
        // beside it already tells you, and the graph opens a second window,
        // which is not what a compact list is for.
        minimal: true,
        Component: SpotsPanel,
        requires: (serverInfo) => spotTabs(serverInfo).length > 0,
    },
    // Announced DX operations: who is on the air from somewhere rare, and who is
    // about to be. Next to Spots because it answers the same kind of question at
    // a different timescale — that one is what turned up in the last ten minutes,
    // this one is what has been announced for the next three months.
    //
    // Collapsed by default. It is a thing you look at once and then go tuning,
    // not while tuning, and the calendar changes on the scale of days.
    //
    // Absent entirely when the calendar is empty, which is the one gate in this
    // file that asks about DATA rather than about what the receiver is
    // configured for. That is deliberate and it is the difference between this
    // and, say, space weather: a receiver either has a space-weather monitor or
    // it does not, and the panel is worth listing either way so somebody can
    // see what it would show. A DXpedition calendar is the same on every
    // receiver in the world, so a panel offering an empty one is not
    // informative — it is a slot explaining that today is a quiet day.
    //
    // With one exception, which is the whole of dxpeditionsPresent's second
    // clause: a calendar that is empty because the receiver could not collect
    // one. That is not a quiet day and the panel is the only thing that can say
    // so — without it the slot vanishes out of somebody's dock with no account
    // of itself, which is the failure this gate was meant to avoid rather than
    // an instance of it. See lib/dxpeditions.js for both halves, and for why a
    // failure to reach the RECEIVER still counts as empty.
    //
    // Minimal: the first five rows, without the Show all switch, the pager or
    // the Show All button.
    {
        id: 'dxpeditions',
        title: 'DXpeditions',
        icon: <PanelIcon.Globe />,
        widget: { w: 380 },
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: DXpeditionsPanel,
        requires: (serverInfo, env) => !!(env && env.dxpeditions),
    },
    // What this receiver can actually hear of the NCDXF/IARU beacon network,
    // which is the most direct propagation reading it can take of itself: the
    // eighteen beacons are the only signals on HF whose position, power and
    // schedule are all known in advance, so which of them arrive is a measured
    // answer to "what is open, and in which direction".
    //
    // Below DXpeditions, and the pair reads down the column as the same
    // question at three timescales — the spot feeds are the last ten minutes,
    // this is the last hour of the bands themselves, that is the next three
    // months of announcements.
    //
    // Collapsed by default, and that is what makes it free: Section does not
    // mount a closed body, so a listener who never opens it never fetches
    // anything at all.
    //
    // Gated on the CW skimmer alone, and deliberately NOT on having heard
    // anything — unlike DXpeditions above, whose calendar is the same on every
    // receiver in the world and so says nothing when it is empty. An empty
    // beacon panel is a reading: it means the bands are shut, or that this
    // skimmer is not listening where the beacons transmit, and either is worth
    // being told.
    //
    // Minimal: the beacon rows, without the window and band pickers, the band
    // strip, the figures or the map.
    {
        id: 'ncdxf',
        title: 'NCDXF Beacons',
        icon: <PanelIcon.Beacon />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: NCDXFPanel,
        requires: (serverInfo) => !!(serverInfo && serverInfo.cw_skimmer),
    },
    {
        id: 'callsign',
        title: 'Callsign lookup',
        icon: <Icon.Search />,
        widget: { w: 360, h: 480 },
        dock: 'left',
        // `fill` only takes effect in the bottom dock, so it stays declared: it
        // says what this panel should do if someone moves it there. In a side
        // dock the result pane's own max-height caps it instead.
        fill: true,
        // Minimal: the result on its own. Most lookups start from a click on a
        // spot or an activity row, not from typing, so the box is optional.
        minimal: true,
        Component: CallsignPanel,
        // The lookup provider is configured per instance; without it every
        // request would 503, so the panel is absent rather than broken.
        requires: (serverInfo) => !!(serverInfo && serverInfo.lookup_service),
    },
    // Under Callsign lookup, and for the same reason it is there: both are
    // things you glance at while listening rather than controls you work.
    // Minimal: the picture and how long ago it arrived.
    {
        id: 'sstv',
        title: 'SSTV',
        icon: <Icon.Picture />,
        dock: 'left',
        minimal: true,
        Component: SSTVPanel,
        // The addon decodes the pictures; without it there is nothing to show
        // and every request would 404.
        requires: (serverInfo) => sstvAvailable(serverInfo),
    },
    // What the VLF sferic addon is hearing. Beside SSTV because it is the same kind
    // of panel — an addon's headline, glanced at while listening to something else,
    // with its own page a click away for the detail.
    //
    // Minimal: the four figures and the minute of activity, without the list of
    // strikes or the link out. "Is it striking, and how hard", from across the room.
    {
        id: 'lightning',
        title: 'Lightning',
        icon: <Icon.Bolt />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: LightningPanel,
        // The addon detects the strikes; without it there is no stream to open and
        // every request would 404.
        requires: (serverInfo) => lightningAvailable(serverInfo),
    },
    // The AX.25 frames the packet addon is decoding. Beside the other two addon
    // panels, and the same bargain: the headline here, the whole application a click
    // away. Not the audio preview it also serves — a receiver that plays a second
    // stream over the one you are listening to has misjudged what a dock is for.
    //
    // Minimal: the frames alone. A decoded frame says what it is by being one.
    {
        id: 'packet',
        title: 'Packet',
        icon: <Icon.Packet />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: PacketPanel,
        requires: (serverInfo) => packetAvailable(serverInfo),
    },
    // What the ionosphere is doing to the standard time stations, from the doppler
    // addon. With the other addon panels, and the same bargain: the state of things
    // here, the curves and the CSV on the addon's own page.
    //
    // Minimal: the stations alone, without the summary above them — which is a summary
    // of those rows, and so the first thing to go when there is no room.
    {
        id: 'doppler',
        title: 'Doppler',
        icon: <PanelIcon.Doppler />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: DopplerPanel,
        requires: (serverInfo) => dopplerAvailable(serverInfo),
    },
    // The last maritime safety broadcast on each NAVTEX frequency, from the addon that
    // watches both of them. With the other addon panels.
    //
    // Minimal: the message without the picker, which turns the panel into whichever
    // frequency was last chosen, pinned to the dock.
    {
        id: 'navtex',
        title: 'NAVTEX',
        icon: <Icon.Anchor />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: NavtexPanel,
        requires: (serverInfo) => navtexAvailable(serverInfo),
    },
    // The last weather fax page each frequency produced, from the WEFAX addon. Next to
    // NAVTEX because they are the same panel doing the same job for the same kind of
    // broadcast — one long thing at a time, of which a dock column shows the top.
    //
    // Minimal: the page without the picker, which pins one frequency's latest chart to
    // the dock. The modal still opens from there.
    {
        id: 'wefax',
        title: 'Weather fax',
        icon: <Icon.Fax />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: WefaxPanel,
        requires: (serverInfo) => wefaxAvailable(serverInfo),
    },
    // Callsigns the voice skimmer addon has heard spoken on SSB: what it confirmed,
    // and what it was sure enough of to spot. With the other addon panels.
    //
    // Minimal: the two columns without the counts or the link, which is the panel.
    {
        id: 'voiceskimmer',
        title: 'Voice skimmer',
        icon: <Icon.Mic />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: VoiceSkimmerPanel,
        requires: (serverInfo) => voiceSkimmerAvailable(serverInfo),
    },
    // Aeroplanes heard on shortwave, from the HFDL addon: a world map with the traffic
    // on it, and a modal with the same map several times the size and the aircraft
    // beside it. Everything else the addon knows — per-frequency statistics, the
    // network, propagation, the message feed — stays on its own dashboard, which both
    // the panel and the modal link to.
    //
    // Minimal: the map alone, which is most of why the panel exists.
    {
        id: 'hfdl',
        title: 'HFDL',
        icon: <PanelIcon.Plane />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: HFDLPanel,
        requires: (serverInfo) => hfdlAvailable(serverInfo),
    },
    // Aviation beacons heard on LF, from the NDB addon: the beacons being received as a
    // list, a page at a time, and a modal with them on a map framed on this receiver,
    // with range rings and the list beside it. The spectrum, every carrier, the live
    // Morse copy and the heard log stay on the addon's own dashboard, which both the
    // panel and the modal link to. Directly after HFDL: the other aviation addon.
    //
    // Minimal: the first five beacons, without the header or the pager.
    {
        id: 'ndb',
        title: 'NDB',
        icon: <Icon.Morse />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: NDBPanel,
        requires: (serverInfo) => ndbAvailable(serverInfo),
    },
    // The last 24 hours of wherever the dial is, as a picture. Next to SSTV
    // because it belongs to the same kind of panel: something you glance at
    // while listening, not something you work.
    //
    // The panel follows the dial — the band you are in if the server records
    // it, otherwise the wideband HF view — and only asks the server for
    // anything while it is open, because Section unmounts a closed panel's
    // body. The full-resolution image is a click away in a modal, with the
    // frequency and time scales; the panel itself shows the thumbnail, which
    // is tens of kB against the full image's megabytes.
    //
    // Minimal: the picture alone.
    // The band the dial is in, at the resolution the receiver records it — the
    // per-band card from band_activity.html, for one band. Next to the
    // spectrogram because the two are the same kind of thing: a picture of the
    // band that is not the main waterfall.
    //
    // Collapsed by default, and collapsed means disconnected: the panel holds an
    // EventSource while it is mounted, and Section only mounts an open one.
    //
    // Minimal: the chart alone, without the range controls.
    {
        id: 'bandspectrum',
        title: 'Band Spectrum',
        icon: <Icon.ViewSpectrum />,
        widget: { w: 380 },
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: BandSpectrumPanel,
        // The per-band FFTs are the noise floor monitor's; without it there is
        // no stream to subscribe to.
        requires: (serverInfo) => !!(serverInfo && serverInfo.noise_floor),
    },
    {
        id: 'spectrogram',
        title: 'Spectrogram',
        icon: <Icon.ViewWaterfall />,
        widget: { w: 420 },
        dock: 'left',
        // Ships collapsed, and collapsed means silent: Section mounts a panel's
        // body only while its section is open, so a closed one has no image
        // request and no timer. A 24-hour picture is something you go and look
        // at, not something worth a request a minute from every session that
        // never opens it.
        defaultOpen: false,
        minimal: true,
        Component: SpectrogramPanel,
        // Nothing is recorded, so nothing to show.
        requires: (serverInfo) => spectrogramEnabled(serverInfo),
    },
    {
        id: 'addons',
        title: 'Addons',
        icon: <Icon.Puzzle />,
        dock: 'left',
        Component: AddonsPanel,
        // Nothing to show on a receiver with no addons, so the panel does not
        // appear at all rather than occupying a slot to say so.
        requires: (serverInfo) => addonList(serverInfo).length > 0,
    },
    // Rotator and antenna switch are independent options — an instance may run
    // either, both or neither, so each panel gates on its own flag and is
    // absent entirely (not just empty) when the operator has not enabled it.
    {
        id: 'rotator',
        title: 'Rotator',
        icon: <Icon.Compass />,
        dock: 'left',
        defaultOpen: false,
        // Minimal: where the beam is pointing, the dial to swing it, and Stop.
        minimal: true,
        Component: RotatorPanel,
        requires: (serverInfo) => !!(serverInfo && serverInfo.rotator && serverInfo.rotator.enabled),
    },
    {
        id: 'antenna',
        title: 'Antenna switch',
        icon: <Icon.Antenna />,
        dock: 'left',
        defaultOpen: false,
        // Minimal: the antenna buttons and what is live, without the history.
        minimal: true,
        Component: AntennaPanel,
        requires: (serverInfo) => !!(serverInfo && serverInfo.ant_switch && serverInfo.ant_switch.enabled),
    },

    // Rewind and replay the last thirty seconds, audio and spectrum together.
    // The buffer runs while this panel is in the layout — see TimeshiftWatch —
    // so hiding it is how somebody who will never rewind stops paying for it.
    // Directly above the Recorder, its neighbour in the Audio group: one keeps
    // the last thirty seconds, the other keeps what comes next.
    // Minimal: the status line carrying how far behind, the bar and the
    // transport — without the big clock, the bar's scale or the explainer.
    {
        id: 'timeshift',
        title: 'Timeshift',
        icon: <Icon.Replay />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Badge: TimeshiftBadge,
        Component: TimeshiftPanel,
    },

    // Minimal: status, clock and buttons. The format is chosen once.
    {
        id: 'recorder',
        title: 'Recorder',
        icon: <Icon.Record />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: RecorderPanel,
    },

    // CAT sync with a transceiver. Collapsed by default, and deliberately so:
    // opening it is what starts the 14 MB Hamlib download, since that is the
    // point at which someone has asked for CAT. (Serial auto-connect fetches
    // it too, but only once it has found the radio's adapter plugged in.)
    {
        id: 'radiocontrol',
        title: 'Radio control',
        icon: <PanelIcon.Transceiver />,
        dock: 'left',
        defaultOpen: false,
        // Minimal: the rig's frequency, mode and TX state — the readout is the
        // part worth keeping in view once the link is set up.
        minimal: true,
        Component: RadioControlPanel,
    },

    // The mapped hardware surfaces — a FlexControl dial or a MIDI surface.
    // Independent of Radio control above: either may drive the receiver while a
    // rig is synced. Collapsed by default; it does nothing until someone
    // attaches a device.
    {
        id: 'sdrcontrol',
        title: 'SDR control',
        icon: <Icon.Knob />,
        dock: 'left',
        defaultOpen: false,
        // Minimal: the connection line — is the dial still attached, and the
        // button to attach or drop it. The mapping table and the learn flow are
        // setup, done once.
        minimal: true,
        Component: SDRControlPanel,
    },

    // Minimal, for both bookmark lists: the search box and what it finds. A list of a few
    // hundred is for browsing, which is what the full view is; cut down they answer "where
    // is the one called X", and until something is typed they are two rows tall. The local
    // one also drops everything that *writes* — Current, Import, Export, the edit and
    // delete beside a row — because saving is done once and tuning to what was saved is
    // done every day.
    {
        id: 'bookmarks',
        title: 'Bookmarks',
        icon: <Icon.Bookmark />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: BookmarksPanel,
    },
    {
        id: 'localbookmarks',
        title: 'Local bookmarks',
        icon: <PanelIcon.OwnBookmark />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: LocalBookmarksPanel,
    },
    // A leaderboard of where the dial actually spends its time, under the two
    // bookmark lists because it is the third of the same kind: one you curate,
    // one you save locally, and one that curates itself.
    // Minimal: the top five, without Show more, what is being timed now, or Clear.
    {
        id: 'topfreq',
        title: 'Most used',
        icon: <PanelIcon.Star />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: TopFreqPanel,
    },
    // Minimal: the search box and its matches, without the page that opens on the band the
    // receiver is in — the dial and the marker bar are both already saying that, and this
    // is the view you shrank to get the space back.
    {
        id: 'bands',
        title: 'Band plan',
        icon: <Icon.List />,
        dock: 'left',
        defaultOpen: false,
        minimal: true,
        Component: BandsPanel,
    },

    // Minimal: the two bar meters and the squelch. The numeric readouts and the
    // SNR trace are the same information at a resolution you only want when you
    // are studying a signal rather than glancing at it; the squelch stays
    // because it is a threshold on the SNR the meter is drawing, and it is the
    // one control here you touch while listening.
    { id: 'signal', title: 'Signal', icon: <Icon.Gauge />, dock: 'right', minimal: true, Component: SignalPanel },
    // Measuring a piece of the spectrum: draw a region on the display and read
    // its width, its skirts, how far it stands above the noise and how much of
    // that moves.
    //
    // Under Signal, and that is the whole placement argument. Signal says how
    // strong the thing you are tuned to is; this says how wide and how strong
    // anything you draw a box round is. They are the same question asked of the
    // dial and of the display, and an operator reaching for one has usually just
    // reached for the other.
    //
    // Ships collapsed, which is not the same as the hidden it started out as.
    // Hiding it was the wrong call — a panel that takes the display's presses,
    // where a drag draws a region instead of panning and a click does not tune,
    // ought to be something you notice exists, and hidden made it undiscoverable
    // rather than deliberate. Collapsed is the middle the first two attempts
    // missed: the header is there in the dock with its icon and title, so it is
    // found by reading the column, while the body stays out of a dock that has
    // more to show than room to show it. What guards the mode either way is that
    // nothing happens until Start is pressed, and that once it is there is a
    // badge over the spectrum saying so with the Stop button on it.
    //
    // Minimal: the readings and the run, without the buttons that act on them
    // or the settings behind them. The rule the other panels follow — a cut-down
    // panel is a readout — and it suits this one particularly well, since the
    // tool is driven from the spectrum rather than from here.
    {
        id: 'measure',
        title: 'Measure',
        icon: <Icon.Callipers />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: MeasurePanel,
    },
    // Directly under the two readouts above it: the band you are on and how it
    // is doing are read together, and the chips are a row of buttons rather than
    // a wide table — they fit a dock column better than they fit the bottom
    // rail.
    // Minimal: the amateur bands only, without the operator's quick-tune row.
    {
        id: 'quickbands',
        title: 'Quick bands',
        icon: <Icon.Grid />,
        dock: 'right',
        minimal: true,
        Component: QuickBandsPanel,
    },
    // Directly under Quick bands, because it is the same answer with the working
    // shown: the keys above are a band painted green or amber, and this is the
    // noise floor, the dynamic range and the FT8 SNR that decided the colour.
    //
    // Collapsed by default, and collapsed means silent: Section mounts a panel's
    // body only while its section is open, so a closed one holds no timer and
    // makes no request. Open, it is one request a minute — see lib/bandNoise.js,
    // which enforces that as a floor rather than merely a timer period.
    //
    // Minimal: the band, its condition and the two figures that decide whether
    // to stay on it, without the picker, the rest of the readouts and the
    // all-bands table.
    {
        id: 'bandstats',
        title: 'Bands',
        icon: <Icon.Bars />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: BandStatsPanel,
        // Every figure here is the noise floor monitor's; without it
        // /api/noisefloor/latest is a 503 and the panel has nothing to show.
        // Same gate the band spectrum panel uses.
        requires: (serverInfo) => !!(serverInfo && serverInfo.noise_floor),
    },
    // Under the band panels, for the same reason Quick bands sits under Signal:
    // those say how each band is doing right now and this says why,
    // and both are read as one answer to "where should I be listening".
    // Collapsed by default — the top bar already carries the summary, and its
    // click opens this — but the header is right there under the bands.
    // Minimal: the grade, the four indices and the storm scales, without the
    // band table and the forecast.
    {
        id: 'spaceweather',
        title: 'Space weather',
        icon: <Icon.Sun />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: SpaceWeatherPanel,
        // The monitor is optional and off by default; without it every request
        // to /api/spaceweather fails, so the panel is absent rather than
        // permanently empty. Same gate the top bar's summary uses.
        requires: (serverInfo) => !!(serverInfo && serverInfo.space_weather),
    },
    // How this receiver is doing against every other one, on the networks it
    // reports into. Under space weather because they are the same kind of
    // question asked at two scales — that one is how the ionosphere is behaving,
    // this one is what this station managed to hear through it.
    //
    // Collapsed by default: it is a thing you look at now and then rather than
    // while tuning, and it updates four times an hour.
    //
    // Absent on a receiver that reports to none of the three, via `rank_sources`
    // in the description — a field added for this, because nothing already there
    // could tell whether WSPR ranking was on. See rankingAvailable, and
    // BuildRankSources in stats_rank_summary.go.
    //
    // The panel still has its own empty state, and that is not redundant: this
    // gate says whether the networks are *configured*, and the panel says whether
    // they have produced a standing for this callsign yet. A receiver that is set
    // up to report but has not appeared in a table keeps the panel and is told so.
    //
    // Minimal: the headline rows without the per-band detail or the footnotes.
    {
        id: 'ranking',
        title: 'Ranking',
        icon: <Icon.Podium />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: RankingPanel,
        requires: (serverInfo) => rankingAvailable(serverInfo),
    },
    // Under space weather, and the pairing is the point: one says what the
    // ionosphere is doing and the other what the sky is. Both end up in the
    // noise floor.
    //
    // No `requires`: /api/description does not say whether a weather source is
    // configured, so the panel asks the endpoint and says what it was told.
    // Minimal is the glance — conditions, temperature, wind.
    {
        id: 'weather',
        title: 'Weather',
        icon: <Icon.Cloud />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: WeatherPanel,
    },
    // Headlines from ARRL or RSGB. No `requires`: the feeds are on the public
    // internet rather than on this receiver, so nothing about the instance
    // decides whether the panel can work — see lib/news.js for the relay it
    // depends on and what happens when that is down.
    // Minimal: the headlines, without the source picker or the pager.
    {
        id: 'news',
        title: 'News',
        icon: <Icon.News />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: NewsPanel,
    },
    // Which cities are shown is the operator's; see lib/clocks.js. Nothing here
    // touches the receiver, so there is no `requires`.
    // Minimal: the faces, without the city picker.
    {
        id: 'clocks',
        title: 'World clocks',
        icon: <Icon.Clock />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: ClocksPanel,
    },
    // Directly under World clocks, which is the panel somebody is already looking
    // at when they wonder whether the clock they are reading is right. The two are
    // opposites worth having together: that one shows other people's time from
    // this machine's clock, and this one shows this machine's clock against a
    // transmitter — the only reading in the interface that does not trust the
    // device it is drawn on.
    //
    // Minimal: the clock, local time, this device's error and the reference. The
    // date, the dial, the figures and the link go; those four are the panel.
    {
        id: 'time',
        title: 'Time',
        icon: <Icon.TimeSignal />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: TimePanel,
        // The addon decodes WWV/WWVH/WWVB and serves the time; without it there is
        // nothing to measure against and every request would 404.
        requires: (serverInfo) => ntpAvailable(serverInfo),
    },
    // Minimal: volume and channel — the two worked at while listening. The
    // device, the buffer and the stream format are set once a session, and
    // noise reduction is its own panel below. Squelch is in Signal, next to the
    // SNR meter it thresholds.
    { id: 'audio', title: 'Audio', icon: <Icon.Volume />, dock: 'right', minimal: true, Component: AudioPanel },
    // Directly under Audio, which is where it was until it became a panel — see
    // NoisePanel for why it moved. Registered here rather than appended, so an
    // existing layout gets it in the same place a new one does: LayoutContext
    // places a panel it has never seen beside its registry siblings.
    //
    // No `requires`: the panel is shown whether or not the receiver runs any
    // filters, and DspControl says which it is. A receiver with none gets a
    // panel with a line explaining that, not a panel that is missing.
    // Minimal: the switches — blanker, client NR, server filter and its chips
    // — without the tuning sliders under them.
    {
        id: 'noise',
        title: 'Noise reduction',
        icon: <PanelIcon.Quiet />,
        dock: 'right',
        minimal: true,
        Component: NoisePanel,
    },
    { id: 'filters', title: 'Audio filters', icon: <PanelIcon.Equaliser />, dock: 'right', defaultOpen: false, Component: AudioFiltersPanel },
    // Spoken frequency and mode, for operating without watching the screen.
    // Ships collapsed and switched off: a receiver that starts talking on its
    // own is one somebody has to work out how to silence.
    // Minimal: the switch and what is being announced. The voice and the speed
    // are chosen once.
    // Keyboard shortcuts. The keys live in lib/shortcuts.js; what they *do* is
    // the same function catalogue the SDR control panel maps a MIDI surface to,
    // so a function added there appears here with no change to either panel.
    // Minimal: the switch and the list, without adding or resetting.
    {
        id: 'shortcuts',
        title: 'Shortcuts',
        icon: <Icon.Keyboard />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        // Off a phone's tab bar to begin with: a handset has no keys to press,
        // so this is a panel of bindings that cannot be used taking a slot in a
        // row where every slot is one somebody could. Hidden rather than absent
        // — a phone on a keyboard case is a real thing, and the Layout panel
        // brings it back for anyone who has one.
        mobile: { hidden: true },
        Component: ShortcutsPanel,
    },
    {
        id: 'announcements',
        title: 'Announcements',
        icon: <PanelIcon.Megaphone />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: AnnouncementsPanel,
    },
    // OS media controls — lock screen, Control Centre, notification shade, media
    // keys. Ships collapsed because it is a per-device preference rather than
    // part of operating the receiver, and absent entirely on a browser with no
    // Media Session API, where the panel could only say so.
    // Minimal: the switch and the card the OS is showing, without the ⏮/⏭ setup.
    {
        id: 'mediasession',
        title: 'Media controls',
        icon: <Icon.LockScreen />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: MediaSessionPanel,
        requires: () => typeof navigator !== 'undefined' && 'mediaSession' in navigator,
    },
    // Minimal: the traces alone. Timebase, contrast and resolution are set once
    // and then watched, and in a side dock they cost more height than the views.
    {
        id: 'scope',
        title: 'Audio scope',
        icon: <PanelIcon.Scope />,
        widget: { w: 380 },
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: ScopePanel,
    },
    { id: 'display', title: 'Display', icon: <PanelIcon.Monitor />, dock: 'right', defaultOpen: false, Component: DisplayPanel },
    // Who else is on the receiver, as a list or as dots across the bands, and the
    // map popup that shows where they are.
    // Minimal: the chosen view without the count, the switch and the map button.
    {
        id: 'listeners',
        title: 'Listeners',
        icon: <Icon.Users />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: ListenersPanel,
    },
    // Minimal: the link block — sockets, throughput and the spectrum view.
    // The receiver's identity is read once and then known.
    {
        id: 'status',
        title: 'Receiver info',
        icon: <Icon.Info />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: StatusPanel,
    },
    // Directly under Receiver info, because it is the same question with the
    // working shown: that panel is this session's numbers as they stand, and
    // this is the ones worth watching move. The audio buffer is the first of
    // them — it used to sit under the meters in Signal, where a chart of how
    // the sound is getting here read as a chart about the signal.
    //
    // Ships collapsed. A delivery chart is what you open when the audio
    // stutters, not something you operate with; and it draws at frame rate
    // while it is open, which is a further reason not to leave it running for
    // everybody by default — a collapsed dock leaves the canvas at zero and the
    // loop with nothing to do.
    //
    // Minimal: the audio queue and the connection, and nothing else. Those two
    // are the charts with a failure in them — one draws the stutter and the
    // other draws the stall that caused it — so between them they answer "is
    // something wrong" in a fraction of the height. The frame rate, the feed
    // rate and the process load are the follow-up question, and the cards are
    // facts that were true before you looked.
    {
        id: 'stats',
        title: 'Stats',
        icon: <Icon.Trace />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: StatsPanel,
    },
    // Ten games, one at a time — the widget of the same name, native. On the
    // right dock with the other things you are not operating the receiver with,
    // and closed by default: it is for the hours between signals, not the
    // signals. See GamesPanel for what the port kept and what it threw away.
    //
    // Minimal: the game and its picker, without the rules button — you must still
    // be able to change game from a minimised panel. See GamesPanel.
    {
        id: 'games',
        title: 'Mini Games',
        icon: <Icon.Dice />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: GamesPanel,
    },
    // Minimal: the list of panels alone, in its groups. The float opacity, what
    // the dock chooser means and the grouped/flat choice are all set once and
    // left; what brings somebody back here is turning one panel on or off.
    {
        id: 'layout',
        title: 'Layout',
        icon: <PanelIcon.Arrange />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: LayoutPanel,
    },
    // What the receiver has told you lately, and how much it is allowed to interrupt.
    // Closed by default: the toasts are the feature and they need no panel open to
    // appear — this is where you come to read one you missed or to turn them down.
    //
    // Minimal: the list alone. The settings are set once and left.
    {
        id: 'notifications',
        title: 'Notifications',
        icon: <Icon.Bell />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: NotificationsPanel,
    },
    // Beside Layout, because it is the same kind of housekeeping and because
    // the arrangement built there is one of the things worth keeping.
    // Minimal: export, import and the merge/replace choice, without the
    // per-section switches — most backups are all of it.
    {
        id: 'backup',
        title: 'Backup',
        icon: <Icon.Archive />,
        dock: 'right',
        defaultOpen: false,
        minimal: true,
        Component: BackupPanel,
    },

    // The cluster the dxcluster addon runs, as a terminal — the widget of the
    // same name, native.
    //
    // Left, open, and deliberately not usable there: the panel needs eighty columns and
    // a side dock has a third of that, so in one it shows two buttons that move it to
    // the bottom dock or float it, and connects to nothing. The bottom dock is where it
    // belongs and the wrong place to start — it is the busiest dock by default, and a
    // receiver that opens with a terminal across the bottom has led with the wrong
    // thing. See the note at the top of DXClusterPanel.
    //
    // The login survives the panel: it lives in lib/dxclusterSession.js, so collapsing
    // the dock it is in — or peeking at that dock, or dragging the panel elsewhere —
    // keeps the cluster and the transcript. Only Disconnect, a side dock or a reload
    // ends it.
    //
    // Minimal: the transcript and the command line, without the quick commands.
    {
        id: 'dxcluster',
        title: 'DX cluster',
        icon: <PanelIcon.Terminal />,
        widget: { w: 680, h: 460 },
        dock: 'left',
        fill: true,
        minimal: true,
        Component: DXClusterPanel,
        // Present only where the addon is: without it every request 404s and
        // the panel could only say so.
        requires: (serverInfo) => dxClusterAvailable(serverInfo),
    },

    // A line of its own along the bottom dock: a long, thin panel given an equal fifth of
    // the row would be neither. The Multipad's counterpart for a mouse, so it
    // stays off phones as the Multipad stays off a desktop.
    //
    // Minimal: one line. The dial and its step, the modes, the bands and the squelch.
    {
        id: 'controlbar',
        title: 'Control bar',
        icon: <PanelIcon.ControlBar />,
        dock: 'bottom',
        ownRow: true,
        minimal: true,
        desktopOnly: true,
        fitHeight: true,
        // Wide enough for one line of all five blocks, and held to the room there is.
        float: { w: 1130, h: 110, anchor: 'bottom-left' },
        widget: { w: 1130 },
        Component: ControlBarPanel,
    },
    // The launcher for the extensions, not the extensions themselves: an open
    // extension is a window of its own (extensions/ExtensionWindow.jsx) and
    // never joins the dock layout.
    {
        id: 'extensions',
        title: 'Extensions',
        icon: <Icon.Plug />,
        widget: { w: 380 },
        dock: 'bottom',
        // A launcher: a list of a few names needs half the width its neighbours
        // do, and the room is better spent on chat or the spot tables.
        weight: 0.5,
        Component: ExtensionsPanel,
        // Present only when this receiver enables at least one extension v2 can
        // actually render. A receiver with none — or one whose extensions are
        // all still to be written for v2 — gets no panel rather than a list of
        // things that cannot be opened. `enabled` is false until
        // /api/extensions answers, so the panel appears with the reply instead
        // of flashing up empty first. An extension that can run in the browser
        // alone (Speech-to-Text on a device with a recogniser) counts, so such
        // a browser gets the panel on any receiver.
        requires: (serverInfo, env) => env.extensions.list.some((e) => e.enabled),
    },
    {
        id: 'voice',
        title: 'Voice activity',
        icon: <PanelIcon.Speech />,
        widget: { w: 420, h: 440 },
        dock: 'bottom',
        fill: true,
        // Two short lines per detection, so it reads fine at half width.
        weight: 0.5,
        // Minimal: the detections alone, without the scope switch, the count
        // and the button to the full page.
        minimal: true,
        Component: VoiceActivityPanel,
        // The detector runs off the noise floor monitor, so an instance
        // without it has nothing to show and the panel is absent rather than
        // permanently empty — the same gate v1's service applies before it
        // starts polling.
        requires: (serverInfo) => !!(serverInfo && serverInfo.noise_floor),
    },
    // Minimal: the conversation, without the user list beside it.
    // Like the cluster terminal, this one needs more width than a side dock has, and in
    // one it shows two buttons that move it to the bottom dock or float it rather than
    // rendering a room nobody can read. See components/DockTooNarrow.jsx.
    {
        id: 'chat',
        title: 'Chat',
        icon: <Icon.Chat />,
        widget: { w: 560, h: 420 },
        dock: 'bottom',
        fill: true,
        minimal: true,
        Component: ChatPanel,
        Badge: ChatBadge,
        // Two ways there is no chat here, and neither should leave a panel in
        // the dock explaining itself.
        //
        // The receiver may not run one: `chat_enabled` is the server's own
        // answer (see chat/ChatContext.jsx), and a panel that occupies a slot
        // to say "Chat is not enabled on this receiver" is a panel offering a
        // feature the receiver does not have. Every other optional panel —
        // Doppler, NAVTEX, WEFAX — is simply absent instead, and this is now
        // the same.
        //
        // Or a host may say there is to be no chat at all, and one does: the
        // chat belongs to whichever receiver you are on, and Apple's Guideline
        // 1.2 requires an app carrying user-generated content to offer
        // moderation, reporting and blocking for it — none of which this client
        // can provide on somebody else's receiver. So the iOS client declares
        // `chat: false`. Absent means yes, so browser, desktop and Android are
        // unchanged.
        requires: (serverInfo) => chatAllowed() && !!(serverInfo && serverInfo.chat_enabled),
    },
    // Off by default: a diagnostic, not something to occupy a slot in the dock
    // until someone goes looking for it in the layout manager.
    {
        id: 'log',
        title: 'Events',
        icon: <PanelIcon.Entries />,
        widget: { w: 460, h: 380 },
        dock: 'bottom',
        defaultOpen: false,
        defaultHidden: true,
        fill: true,
        // Minimal: the entries and the Show more under them, without Export or
        // Clear — see LogPanel. A diagnostic somebody wants *visible* while
        // they work on something else is exactly the case for a minimal view.
        minimal: true,
        Component: LogPanel,
    },
];

// The registry: what ships, then whatever this receiver's operator has enabled.
//
// Built once, at module init, from the synchronous manifest cache — never from a
// fetch. `LayoutProvider` is the outermost provider in App.jsx and reconciles a
// stored layout against this list before the first render, so a registry that
// filled in afterwards would be a registry that is empty at exactly the moment
// it is read. See custom/cache.js for why the cache holds what it needs to.
//
// Custom entries come last, so they land at the end of the layout manager's list
// and, in a dock, below the panels that ship — which is the right default for
// something added to a receiver rather than built into it.
//
// A panel enabled by the operator since this page loaded appears on the next
// load. Making the registry itself reactive would mean panels arriving and
// leaving underneath a reconciled layout, which is the problem this arrangement
// exists to avoid; a panel *removed* needs no such thing, because that is
// `usePanelApplies` below.
export const PANELS = [
    ...BUILT_IN,
    // Bound to its own entry: a dock renders `<panel.Component minimal={…} />`
    // and passes nothing else, so the manifest and the provenance have to travel
    // with the component rather than as props.
    ...panelEntries(
        cachedPanels(),
        (entry) => (props) => React.createElement(CustomPanel, { ...props, panel: entry }),
        new Set(BUILT_IN.map((p) => p.id)),
    ),
];

export const PANEL_BY_ID = Object.fromEntries(PANELS.map((p) => [p.id, p]));

/**
 * A predicate for "does this panel apply to the receiver we are connected to".
 *
 * Every place that lists panels — both docks, the floating layer, the mobile tab
 * bar and the layout manager — has to agree, or a panel could be hidden in one
 * and offered in another. So the gate lives here rather than being spelled out
 * four times.
 *
 * `requires` gets `/api/description` first, because that is what nearly every
 * gate asks about, and an environment object second for the ones that need
 * something else: the Extensions panel depends on `/api/extensions`, a separate
 * endpoint that answers separately.
 */
export function usePanelApplies() {
    const { serverInfo } = useRadio();
    const extensions = useExtensions();
    const live = useLivePanelIds();
    const dxpeditions = useDXpeditionsPresent();
    const desktop = useShellInForce() === 'full';
    return useCallback(
        // The host's list first, and it is not a question about this receiver:
        // a client that does not want a panel does not want it whatever the
        // receiver offers. See lib/hostPanels.js.
        (p) => !hiddenByHost(p.id)
            && (desktop || !p.desktopOnly)
            // Then, for a custom panel, whether the operator still has it
            // enabled. This is the whole of the removal story: the panel leaves
            // the docks, the layout manager and the mobile tabs, while its
            // stored placement and its hidden flag stay where they are — so
            // enabling it again puts it back exactly as it was left.
            //
            // Note what this deliberately does *not* test: whether the panel's
            // body has loaded. Gating on that would drop the row out of the
            // layout manager at precisely the moment somebody is there working
            // out why a panel is not showing. Loading and failure belong inside
            // the panel, which is already listed and already switchable.
            && (!p.custom || live.has(p.id))
            && (!p.requires || p.requires(serverInfo, { extensions, dxpeditions })),
        [serverInfo, extensions, live, dxpeditions, desktop],
    );
}

/**
 * Whether this receiver is publishing a DXpedition calendar with something in
 * it. Subscribed rather than fetched here, for the reason useLivePanelIds gives:
 * the store lives for the whole session while whatever watches it may never be
 * mounted, and the answer is wanted before the panel it gates is ever drawn.
 */
function useDXpeditionsPresent() {
    const [present, setPresent] = useState(dxpeditionsPresent);
    useEffect(() => onDXpeditions(() => setPresent(dxpeditionsPresent())), []);
    return present;
}

/**
 * The custom panels the receiver currently serves.
 *
 * A store rather than a fetch in a component, on the pattern bridge/settings.js
 * uses: the cache lives for the whole session while whatever watches it may
 * never be mounted.
 */
function useLivePanelIds() {
    const [ids, setIds] = useState(panelIds);
    useEffect(() => onPanels(() => setIds(panelIds())), []);
    return ids;
}
