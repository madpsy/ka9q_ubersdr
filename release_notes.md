# Latest Stable - 0.1.71

## Version 0.1.71 - 23rd December 2026

### New Features
- Added **Spectrum Tiles** which give each VFO its own spectrum and waterfall, side by side in a grid - turn them on per VFO in the VFOs panel (v2 UI, off by default)
- Added **Delete Chat History** for the last hour, day, week, month or all of it - in Admin -> Chat -> Messages
- Added **Lower CPU Use Per Listener** from a newer, faster Opus encoder and fewer packets, which also makes SSB and CW audio cleaner
- Added **FreeDV RADE V2** which is decoded alongside V1, with the version picked automatically - in the FreeDV panel

### Bug Fixes
- Fixed **Multicast Flooding** where every addon container was sent a copy of all radiod audio and status traffic, wasting CPU
- Fixed **Rotator Health Alerts** which were set off when another program used the same rotctld
- Fixed **CW Tuning Step** which started at 100 Hz, too coarse to tune in a CW signal - now 10 Hz (v2 UI)

### Security Fixes
- Updated **Go Libraries and Ubuntu Packages** to clear all high and critical findings in the container scan

## Version 0.1.70 - 13th December 2026

### New Features
- Added **Hermes-Lite 2 Support** which lets a Hermes-Lite 2 be the front end instead of an RX888 (0-36 MHz over Ethernet) - install with install-hub.sh --hl2=INTERFACE, which sets up the network port and flashes the required gateware if needed
- Added **ELAD TM-2 Support** for the ELAD TM-2 (formerly Woodbox TMate 2) tuning console - the knobs and keys control the receiver and the LCD shows frequency, mode, S-meter and step - in the SDR Control panel (v2 UI and desktop client)
- Added **HamNoise Noise Reduction** which runs in the browser with Voice and CW models (Auto picks one for the mode) and is now the default client NR engine - in the Noise panel (v2 UI)
- Added **Signal Panel Meters** where each meter can show S-meter, SNR or dBFS (click the numbers to step through), the SNR meter has peak hold and goes to 60 dB, and a 10 second chart shows the mean, lowest and highest readings (v2 UI)
- Added **CW Graph Waterfall** which shows the band's spectrum behind the spots, with a Runners column naming the latest CQ on each frequency and probable unspotted CW signals listed as Unknown - from the Graph button on the CW tab of the Spots panel

### Bug Fixes
- Fixed **KiwiSDR Emulation Passbands** so each mode (AMN, AMW, USN, CWN and so on) uses the same filter as a real KiwiSDR, including the low pass after AM detection that makes AMN sound narrow
- Fixed **KiwiSDR Emulation Above 30 MHz** where audio could be tuned past 30 MHz with no waterfall to match - it is now held at 30 MHz
- Fixed **Duplicate CW Spots** which appeared twice when both the skimmer feed and the CW skimmer telnet connection were on - with the feed on, it is now the only source
- Fixed **Clock Calibration** in the admin page, which now also handles the Hermes-Lite 2's 38.4 MHz reference
- Fixed **Waterfall Time Marks** which could land in the wrong place after a timeshift replay or going back to live
- Fixed **IF Power Warning** which flagged a front end as critical at -10 dBFS - now -6 dBFS, so a hot but healthy front end (as the HL2 runs) is not flagged

## Version 0.1.69 - 18th November 2026

### New Features
- Added **TX Mute Hangtime** for Rig Control - delays how longer after PTT releases for audio to unmute
- Added **Per Second SNR** which is a new endpoint (consumed  by noisefloor.html with a ? for API examples)
- Added **MCP Endpoints** for additional data available via agents etc. Note MCP now has IP allow list and auth token (enabled by default)
- Added **Chat Moderation** in Admin -> Chat -> Moderation to help with bad actors
- Added **Signal Classifier** which attempts to identity a signal by the audio - this is just an experiment but you will see a new pill above the spectrum/waterfall with a best guess of the type of signal. Accuracy is work in progress. Click the pill to disable
- Added **On-load map shows other instances** which shows all instances on the 'on-load' map. Clicking on an instance shows info/connect button. Can disable in Admin -> Config -> Server -> Nearby Receivers Enabled (only useful with web UI not the desktop client)

### Bug Fixes
- Fixed **Ban IP** which should have worked with CIDR ranges but did not

## Version 0.1.68 - 5th November 2026

### New Features
- Added **Additional VFO Audio** so the 4 VFOs can be used to output demodulated audio rather than just frequency/mode memories
- Added **UberSDR Dial** support - a physical controller with tuning dial and screen - more details to follow on https://ubersdr.org
- Added **Additional hostnames for TLS** which allows the Caddy container to generate certificates for multiple FQDNs

### Bug Fixes
- Fixed **CW Filter** which was not filtering well due to lack of steep enough filters - now a lot tighter

### Other Announcements

It appears websdr.org no longer lists UberSDR emulated websdr instances - I'm not fighting this as entirely reasonable to not want emulated SDRs to be listed and clearly an intentional change on their end.

UberSDR Dial uses a really neat generic hardware control surface availble from AliExpress (thanks K1RA for pointing that out). Search for JC3636K518C or 'ESP32-S3 rotary knob touchscreen'. Photos, futher info and firmware with web-base flasher are available at https://github.com/madpsy/ubersdr_dial

The dial can work as a standard alone receiver (via WiFi) using its built in speaker/output jack or as a controller via Bluetooth or USB (serial) with the Web UI or Desktop Client. These have a surprisingly high quality anodised aluminium detented dial and an easy to read capacitive touchscreen along with an optional built in battery. The one I tested with is model JC3636K718C-I-Y1(RD) (https://www.aliexpress.com/item/1005011771382178.html)

## Version 0.1.67 - 15th Oct 2026

### New Features
- Added **Sample source timestamp** which can be used to more accurately match when a sample was captured (useful for the new NTP addon and potentially TDoA in the future)
- Added **IQ Playground** in the IQ Demod panel in the V2 interface which lets users create flow graphs using blocks (icon/button in the top right of the panel)
- Added **Two new addons** NTP and NDB. The NTP addon can sync time with various HF clock sources. NDB addon can decode Non-Directional Beacons

### Bug Fixes
- Fixed **Unncessary Spectrogram calls** which wasted CPU cycles
- Fixed **PCMv4 protocol lacked SIMD** which again wasted CPU cycles in UberSDR server and clients

### Other Announcements

This new version will replace NTPd with Chrony on the host machine. It will replace Chrony's default config once as well. Customisations after initial upgrade won't be touched so long as the comment header at the top of the file remains.

A new Skimmer addon is under development which will replace all built in skimmers (CW and Digital modes). It is highly optimised and outperforms the current decoders in terms of efficiency, plus adds JTTY and RTTY skimming. More information to follow shortly.

## Version 0.1.66 - 8th Sep 2026

### New Features
- Added **Blocked Bands** which provides a way to block audio from certain bands. In Admin -> Bands set the Group name to 'Blocked' for a given band
- Added **WWV Clock Decoder** extension - supports the major US clock sources - experimental as difficult to test from the UK
- Added **Automatic Addon Updates** whenever UberSDR updates
- Added **DXpedition Panel** showing current and upcoming DXpeditions
- Added **NCDXF Beacon Panel** showing which of the 18 NCDXF/IARU beacons this receiver has heard - needs the CW skimmer

### Bug Fixes
- Fixed **KiwiSDR Registration** for users with public access to the KiwiSDR emulation. I'm not entirely convinced it will remain working but does for now
- Fixed **384 KHz IQ** which allows HPSDR/rtl_tcp etc access to 384 KHz of spectrum - the max was 192 KHz
- Fixed **Buttons on mobile** were partially obscured with curved screen edges (panel/group buttons at the bottom)
- Fixed **Listener Stats** which were being slow and using lots of memory on instances with high number of listeners
- Fixed **CartoDB Maps** by removing them as now require an API key - they didn't add any real value

## Version 0.1.65 - 5th Sep 2026

### New Features
- Added **HPSDR Protocol 1 Support** compatible with SDR Console etc on local networks (previously only Protocol 2)
- Added **Pinned Panels** allowing the top most panel in the left and dock always remain when scrolling (v2 UI)

### Bug Fixes
- Fixed **Connection Draining Issue** in Caddy which meant it sometmes never restarted properly
- Fixed **Slow Session History** which caused slow lookups on busy instances
- Fixed **Buttons on mobile** being difficult to press on some devices due to curve at screen corners

## Version 0.1.64 - 3rd Sep 2026

### Bug Fixes
- Fixed **RX888 Firmware Loading** which is a crticial fix and regression since moving to upstream ka9q-radio

### Important information
The way firmware is loaded onto the RX888 changed in ka9q-radio and this was missed in testing because you're only bitten by it when the RX888 loses power. Mine is plugged into a powered USB hub and so never lost power even after full system reboot and so was never caught.

If you are running 0.1.62 or 0.1.63 and don't update then the RX888 won't start again after power loss unless you upgrade to this release.


## Version 0.1.63 - 1st Sep 2026

### New Features
- Added **Improved Data Compression** for both audio and spectrum streams in the v2 interface. This was intentionally left out of the previous release to prevent too many changes at once.

### Important information

The compression improves Spectrum, Opus (AF compressed) and PCM (AF/IQ uncompressed) streams. This decreases the on-wire bandwidth required for them all. The PCM compression is lossless (bit perfect) and akin to FLAC but tuned for web SDR application (often narrow bandwidth speech/CW) so out performs FLAC for this use case. The spectrum data compression roughly halfs the on-wire throughput for 90% of spectrum shapes. The audio PCM data compression can be up to 2x less throughput. IQ data compresses as well, though unsurprisingly not as well (10-20%).

In short - this release roughly halves the amount of network bandwidth required to serve the majority of listeners using the v2 interface.

## Version 0.1.62 - 31th Aug 2026

### New Features
- Added **128 MSPS (0-60 MHz) Support** for instances with modified RX888 hardare (suitable heat transfer/cooling)
- Added **various v2 UI improvements** including scoll to tune in top frequency readout, per mode tuning steps, tune lock
- Added **Optimised Noise Floor defaults** to reduce CPU overhead
- Added **Upstream ka9q-radio** so UberSDR now follows the official version (currently still applies two patches)

### Bug Fixes
- Fixed the **v2 Bottom Bar** so panels can track height properly
- Fixed websdr.org registration for those running WebSDR emulation with a publically accessible port opened
- Fixed KiwiSDR emulation - including sample rate for AM and removed the 7 step zoom level restriction

### Important information

128 MSPS / 0-60 MHz Support

For instances who want to run at 0-60 MHz note that a new FFTW Wisdom is required, especially on older CPUs. The Generate Wisdom button in Admin -> Radiod will generate (or download from the catalog) the required transforms. Generating for rof3240000 may take several hours. I have already generated wisdoms for some CPUs, including ARM Cortex (that took 26 hours)

WARNING - Do not attempt to run at the wider bandwidth unless your RX888 hardware has been modified. It will be physically damaged otherwise because the factory fitted thermal transfer pads are not sufficient. You have been warned!

You may also need to increase fft-threads in Admin -> Radiod -> fft-threads, this is entirely dependant on your CPU

## Version 0.1.61 - 18th Aug 2026

### New Features
- Added **v2 UI options** in Admin -> UI for default theme, spectrum colours, spectrum style etc

### Bug Fixes
- Fixed **SNR** values, which has been an issue since day one. The SNR values are now passband correct in the v2 UI (legacy UI won't be fixed)


## Version 0.1.60 - 18th Aug 2026

### Bug Fixes
- Minor issue - random rejection of spectrum data SSE endpoint (hopefully this fixes it)

## Version 0.1.59 - 17th Aug 2026

### New Features
- New **User Interface** aptly named 'V2'. This is a massive change to the UI to bring it a modern feel. Going forward this will be the interface which is worked on. The legecy interface is still the default, even in installations, for now. It will need to 'go away' at some point but giving instance owners and end users the ability to decide for now
- New **Native Desktop Clients** for the V2 interface. These clients exist for all major operating systems and architechtures including Windows, Mac and Linux. They can be found on the UberSDR.org website and within the links menu (top left ubersdr icon) in the UI
- Configabble **Bin sizes and update rate** which essentially means how detailed and how fast spectrum data is pushed to clients. You can configure these by re-running the setup wizard (base url/setup-wizard.html) on your instance - they are in Step 2 under 'Resolution' and 'Update Rate'. I still default to 'Medium' for both as there are CPU and Network Bandwidth tradeoffs, but feel free to experiment

### Important information
### Data migration
When your instance updates to 0.1.59 it will undergo a **data migration** from JSON line format to an SQLite database. The progress is shown at the top of the admin page (remember to hard refresh the page if you don't see it). How long this takes depends on how much data there is and how fast your hardware is. Instances which have all band all mode decoding will take longer. It will run in the background and shouldn't take more than **~45 minutes**. Once complete your instance will **automatically restart** - that is expected.
### V2 Toggle
In the UI tab in Admin (again hard refresh browser if you don't see it) there is a **toggle to enable the V2 interface** by default. Changing this toggle does not require a restart (i.e. instant change when you open the UI). There is also a button on the old UI's on-load overlay directing users to V2.
### UI Customisations
Please note: Many of the UI **customisations aren't fully integrated** - this is explained at the top of the UI tab. Also, widgets are not loaded in V2. Most of the widgets I made are integrated directly into V2 but if you have your own be aware they will need modified for V2 when I finish integrating them.
### HTML/BODY customisations
Also be aware that customisations to the HTML head and body will be loaded in V2 but **may not work as you expect** as it's a completely different framework - one of the reasons why I didn't default a staight switch to V2.

### Security Fixes
- XSS vulnerability in the legacy UI chat functionality. Thanks to @magicint1337 for finding and providing a suitable fix

### Other Announcements
- An **Android** and **iOS** client app is in progress for V2, though the V2 interface will work on mobile/tablet via a web browser

## Version 0.1.58 - 14th Jul 2026

### New Features
- Added **Band Activity** dashboard (band_activity.html) which reuses the noise floor data to display per-band spectrum/waterfall as well as other data. Note: the update rate of these is governed by Admin -> Config -> Spectrum -> Background Poll Period ms (default 1000ms). Decreasing this value increases background CPU usage (constant) and Network throughput (when viewing the page). The default 1000 ms is probably a bit slow though, so try decreasing to 250ms to make it more useful without causing unncessarily high resource usage
- Added **Links Menu** in the top left corner of the main web UI for all users (hides on mobile devices). This is a collection of useful links. The defaults are fixed (and dynamically generated depending on enabled features/addons) but you can add new groups/subgroups/links in Admin -> UI -> Custom Menu Links. Emojis are supported, as can be seen in the default set
- Added **Timezone** which defaults to UTC. Please set your TZ using Admin -> Config -> Admin -> Timezone dropdown (it sets the IANA TZ value for you). This is DST aware
- Added **QRSS Grabber** frontend extension (enable in Admin -> Extensions) for viewing very slow speed CW

### Bug Fixes
- Disabling Prometheus metrics crashed UberSDR on startup
- FM/NFM squelch behaviour caused it to sometimes not fully open (not entirely convinced it's fully fixed but we shall see)

### Other Announcements
- DX Cluster Addon supports submitting spots which get distributed internally within the cluster. You need to set SPOT_PASSWORD in its docker-compose.yaml and users need to log in with that password to submit spots
- CW Skimmer Addon now updates Patt3Ch.lst every time it is restarted

## Version 0.1.57

### New Features
- Added **12 KHz AM** instead of 6 KHz for wider broadcast AM stations
- Added **Notification System** for sending notificatiosn to various destinations (Telegram, Email, Web hook and Galactic Unicorn)
- Added **VibeSDR Link** on the on-load overlay. This is a mobile application which is currently in approval stages with Google/Apple (made by @stuey3d)
- Added **SSB AGC Defaults** in Admin -> Config -> Server -> SSB AGC. Check using the web UI first to find prefered values (right click USB/LSB mode butons)
- Added **DX Cluster Combiner** add-on which combines Digi/CW/Voice/DX spots and delivers over Telnet on port 7300 with built in filtering options
- Added **Band Buttons** for bands listed in Admin -> Bands. Each has an optional 'Band Button' value (up to 10 chars) which when set will create a button in the web UI
- Added **Weather** based on instance location. Displayed in a few pages via a public endpoint (/api/weather)

### Bug Fixes
- CW Spot map was missing 3D globe view. When QRZ.com lookups are enabled will also use lat/lon when available instead of country center
- AGC settings in web UI were missing 'Threshold' slider
- DX Cluster was missing additonal log in commands to send (not the addon, the exisitng external cluster support)

### Other Announcements
- Brand new firmware for MS-S5 antenna switches. Not just for UberSDR integration but also improves standalone use too. See [UberANT Github Repo](https://github.com/madpsy/ubersdr_switch) which includes a web based firmware flash tool (Chrome/Edge only)
- Telegram Bot support was added as part of the notification system. This allows you to send commands to the bot and recieve a response from your instance in real time. Examples are view current users, band conditions, system health and PSKr ranking, just to name a few. It can also optionally allow write commands such as change rotator position, antenna switch port and force a version upgrade of the system. It also has a Chat Relay meaning you can join the chat of your instance from Telegram and send/receive chat messages.

## Version 0.1.56

### New Features
- Added **Disable Widgets** per client so users can disable widgets if they wish (audio settings modal for now)
- Added **CW Spot QRZ Lookup** to get lat/lon via QRZ.com if available and enabled
- Added **Dynamic Controls** for mobile users to reduce height of controls
- Added **AGC Controls** for SSB - right click (or long tap) on a mode button. Still in testing but logic now exists

### Bug Fixes
- Safari was broken for various pages with country flags from previous release
- Admin bookmarks manager had various bugs around deletion and editing
- NCDXF Beacons listed bad spots on bands beacons aren't valid on

## Version 0.1.55

### New Features
- Added **Country Flags** lots of country flags in many different places
- Added **EQ and Audio Widgets** which allow easy access to notches/bandpass filter/EQ (enable from UI -> Widgets)
- Improved **Callsign Lookup** including photo for media session and various general improvements. Note for qrz.com images you need a paid qrz.com XML Subscription
- Added **Groups.io** for community discussions and WiKi. Brand new so a bit empty just now. [https://groups.io/g/ubersdr/](https://groups.io/g/ubersdr/)
- Added **Local DX Spots** and quick local bookmark addition by right clicking on the waterfall/spectrum
- Added **NCDXF Beacons** if you have CW Skimmer enabled you can track which beacons have been spotted (ncdxf_beacons.html). Note you must update CW Skimmer first as the previous version missed the beacon segments

### Bug Fixes
- Various media session related bug fixes for Android and Apple
- Display issues in Admin for some tables etc
- CW Skimmer missing beacon segments (thanks K1RA). Requires you to update the skimmer via Admin -> CW Skimmer -> Update button
- CW and DX Cluster markers are now added to the markers section above waterfall without need for the extension to be open

## Version 0.1.54

### New Features
- Added **Antenna Switch** control for use with KiwiSDR compatible switches such as the MS-S5 (complete API)
- Added **Low Cache TTL** in Caddy for assets to help with version upgrades without explicit cache busting techniques
- Added **Marker Tuning** in Media Session and Dial Wheel (on mobile). Skip Prev/Next can either frequency step tune or by marker

## Version 0.1.53

### Bug Fixes
- Waterfall fix for clearing on vertical height change (still has to clear on width change)
- Control docking was meant to be in previous release but was missed
- Server side Noise Reduction takes priority over client side when available (another miss from previous version)

## Version 0.1.52

### New Features
- Added **SNR Squlech** which performs the squelch on the backend meaning when SNR is less than the value no audio is sent to the client
- Added **Sound Modem** extension and separate addon. This is a fully featured 4 channel modem for decoding packet / AX.25
- Added **Leo Bodnar GPSDO** directly into UberSDR - can be used to control an LBE-1420 as well show stats / location data

### Bug Fixes
- Waterfall 'GPU' mode performs more offloading to WebGL
- Reduced unnecessary audio processing overhead

## Version 0.1.51

### New Features
- Added **QRZ.com Lookup** via a Lookup Service. Requires QRZ.com account. Users with XML Subscription get a lot more data but works without
- Added **Wisdom Library** when a Wisdom file is generated successfully it gets uploaded to a library. This can then be fetched by anyone with an identical CPU, saving the generation time. Especially useful on ARM devices and slower x86 where it can take several hours
- Added **Waterfall Resize** which allows you to drag the waterfall to make it taller or shorter using the grab handle underneath the control section
- Added **WAV Record** in the Web UI - for compatibility only - the source is still Opus (HTTPS required due to AudioWorklet)

### Bug Fixes
- Various UI niggles such as changing bandwidth marker colour didn't take affect until zoom/tune change
- RBN Statistics did not allow for hyphen in callsign for lookups

## Version 0.1.50

### New Features
- Added **PSKr/WSPR/RBN Historical Stats** to visualise the station's spot counts and rank inc. space weather (stats_history.html)
- Added **Automatic SAM -> AM transition** when no signal for 2 seconds as weak signals mean no PLL lock and so no audio
- Added **UI Widgets** which are HTML blobs injected into the main UI. This allows creating custom widgets including modifying aspects of the UI. Users can share widgets for others to use (UI tab in Admin). Creating and sharing widgets is for public instances only; private instances can use shared widgets from public instances.
- Added **Server Side DSP** (experimental so button is under Audio Filters -> Noise Reduction) to provide more advanced noise reduction before audio is sent to the client. Runs as a new container. Each type can be enabled/disabled (some use more CPU than others). Extensions feed from audio before these DSP filters so are not affected. Needs enabled via Config -> DSP

### Bug Fixes
- Time (X Axis) on noise floor history page displayed relative rather than absolute times
- Window Zoom on Spectrogram page alterned frequency (X axis)
- Various data sources missing from MQTT (frontend status, frequency reference, voice activity to name a few)
- Audio Filter 'Squelch' parameters sharing some names with with FM 'Squelcn' causing conflict
- CW Decoder frontend extension now works - expects tone around 500 - 700 Hz

## Version 0.1.49

### New Features
- Added **Session Log Retention** to clean up old session logs. Default 30 days, set in Admin -> Server
- Added **ASN/ISP Banning** to provide ability to block problematic ISPs (e.g. VPN providers / hosting companies etc)
- Added **Time limit per 24 hours** to restrict number of seconds an IP has access for per rolling 24 hour window
- Added **WSPR & PSK Reporter Stats** in Decoders tab in Admin when at least one decoder + Reporting is enabled
- Added **Single bandwidth slider** with user preference saving between twin and single bandwidth sliders
- Added **Round 1 KHz button** in the center of the frequency step buttons - rounds to nearest 1 KHz

### Bug Fixes
- Voice Activity 'all' endpoint was not using the cumulative cache so returned fewer results than per band endpoints
- SAM mode missing from bookmarks
- Local and server bookmarks now store and load bandwidth high/low values
- USB/LSB/CWU/CWL mode button ordering fixed
- DX Cluster login being case sensitive when should not be

### Other Announcements
- All required containers and binaries are now distributed for ARM64, meaning the standard installation method works on a Raspberry Pi 5
- CW Skimmer will NOT work on ARM64 - everything else appears to work (albeit some addons may be too much for a Pi 5)
- Note: Pi 5 requires FFTW Wisdom generated and fft-threads set to 2 in the Radiod Config (default is 1). Wisdom generation can take over 6 hours but is essential. Tested to support all band WSPR decode at 5000 cycles and 10 simultaneous web users. Don't expect miracles from it though.
- The RK3588 ARM CPU will be tested next - I suspect this will be able to support a number of digital decoders, addons and hopefully 20 simultaneous web users.

## Version 0.1.48

### New Features
- Added **Add-on Manager** in the Admin Addon tab to make it easier to install/manage add-ons
- Added **RBN Statistics** for those who run CW Skimmer and report to RBN
- Added **Default Audio Buffer** in UI config in case the default 200ms needs changed (users can override)
- Added **Remote Support** which allows optional and temporary access to an instance to diagnose issues (top right of Admin)
- Improved **Spectrogram** to include bands/bookmarks (can togle) and day/night markers

### Bug Fixes
- Unnecessary canvas drawing on the spectrum/waterfall causing high CPU usage
- Limited the number of bookmarks rendered in a span to 100
- Bad EiBi encoding caused ? to show for some character sets
- KiwiSDR emulation was missing the /users endpoint

### Other Announcements
- All public UberSDR instances are registered on [sdr-list.xyz](https://sdr-list.xyz/)

## Version 0.1.47

### New Features
- Added **Media Session Support** which means devices (Apple for now) support media controls when open in a browser
- Added **Benchmarking** to see how many web users your instance can comfortably support (System tab in Admin)
- Added **Better Mobile Support** for viewing on narrow screens including a tuning wheel for touch screens
- Added **Websdr.org Emulation** emulates the original WebSDR - required docker compose changes - will update shortly
- Added **Hide SNR/Noise graphs** in the web UI (optional)
- Added **Chrome Extension** UberSDR Bridge in Chrome Store (Firefox already has one)

### Bug Fixes
- Various fixes related to mobile use

## Version 0.1.46

### New Features
- Added **Spectrogram** which stores one minute samples of wideband and per-band spectral data. Added as a button at the top of the Noise Floor page
- Added **Web UI Config** for changing various defaults which new users see (signal bar/s-meter/contrast etc) as well as a background image behind the spectrum split view chart
- Added **Firefox Extension** which can be used to control multiple instances and sync with FLRig. Works with a physical radio and/or to control other software such as FLDigi or WSJT-X etc. Chrome extension waiting for approval. ['Add to Firefox here'](https://addons.mozilla.org/en-US/firefox/addon/ubersdr-bridge/)
- Added **Signal History Graphs** next to the S-Meter which display 10 second signal history (Peak vs Noise Floor and SNR)
- Added **Pause and Markers** for Audio Visualisation in order to pause and calculate timings of signals
- Added **WSPR Concurrency** to limit the the number of wsprd processes which run at once (default unlimited)
- Added **Chat Ban Button** for banning a user directly from the 'Chat' tab in Admin
- Added **Contrast Slider** on main web UI 'Auto' mode to adjust the waterfall & spectrum chart contrast (makes signals easier to see)
- Added **GPU Waterfall Checkbox** on main web UI which uses sub-pixel rendering for a smoother waterfall
- Added **CPU Govenor Control** in Admin -> System tab to set the CPU mode (performance/powersave etc)
- Added **NTP Sync Monitor** in Admin -> Monitor which compares your system clock with another NTP server (default uses ntp.ubuntu.com) to detect issues with time syncing
- Added **Real Time Feeds** for Digital and CW spots (admin only) which is a direct raw feed from the decoder's outputs. Available in Admin -> Decoders / CW Skimmer

### Improvements
- Improved **User Bookmark Import** to support larger import files and validate them

### Bug Fixes
- Some user preferences on the web UI were not being saved/restored on page re-load

### Other Announcements
- Public instances with WSPR decoding (and logging enabled) can be used with ['Who Can Hear Me?'](https://instances.ubersdr.org/can-hear-me.html) which is an attempt to determine what instances are likely to hear a location on Phone (SSB)
- New recording add-on is in progress which can be used to record and playback multiple audio streams 24/7 or on a schedule for archive purposes

## Version 0.1.45

### Improvements
- Fixed **Regular user session logic** - the bug was only partially fixed in 0.1.44 so this a hot fix release with only this change

## Version 0.1.44

### New Features
- Added **EiBi Boomarks** uses the shortwave database from [www.eibispace.de](http://www.eibispace.de) to dynamically create bookmarks. Enable in Admin -> Config -> EiBi
- Added **Addons** which are seperate self contained decoders for specific background tasks. CW Skimmer, HFDL and SSTV currently available (check [UberSDR.org](https://ubersdr.org) for updates). CW Skimmer can be installed via Admin -> CW Skimmer directly. Note: CW Skimmer requires significant CPU power
- Added **MIDI / FlexControl** extensions for the Web UI to control via DJ Controllers or the FlexControl USB controller
- Added **CPU Temperature** to the Load charts in Admin -> Monitor
- Added **FreeDV** decoder with integration with their reporter service. Enable in Admin -> Config -> Freedv Reporter and Admin -> Extensions
- Added **Network Traffic** in Admin -> Active Sessions now splits network throughput between Local (on the host), LAN and Public Internet
- Added **Audio device selection** in Web UI by clicking on the latency bar in the bottom right. Useful for piping audio to a specific audio device
- Added **Lightweight Audio client** for Windows and Linux designed for piping audio to other applications. Allows saving profiles to switch easily between instances / tuning  & audio settings

### Improvements
- Changed **Waterfall scaling logic** to better align with signals seen in the Spectrum view
- Fixed **Regular user session logic** which was causing incorrect max user limit to be reached
- Fixed **Sporadic permission errors** in Admin via Tunnel caused by an HTTP/3 bug in the Tunnel system
- Fixed **Bookmark Snapping** which cause a bookmark to activate when tuning via on the Waterfall when Spectrum is enabled
- Fixed **Space Weather A+K Index** caused by NOAA changing their API response format
- Fixed **Ordering and colouring** of Noise Floor charts

### In Progress (Coming Soon)
- NavTex Addon for background NavTex decoding

### Other Announcements
- Public instances (with TLS enabled) can be used for ['Smart Listening'](https://instances.ubersdr.org/multi_monitor.html) which can automatically switch instance based on SNR. Example uses: Listening to a net where one instance can't hear all participants. Diversity receive (L+R audio) between two instances

## Version 0.1.43

### New Features
- Added **Admin Session Logs** to show login attempts and current admin sessions (in memory only). Admin -> Active Sessions -> Login History button
- Added **RM Noise** in the web UI and desktop client - see https://rmnoise.com/ (waiting for feedback from the author). RMN button in the UI
- Added **Default frequency / mode** to set what users are tuned to when first opening the UI (config -> admin -> default frequency/mode)
- Added **rtl_tcp service** which emulates an RTL-SDR over the network. Listens on port 1234 - LAN use only. Limited to 192 KHz.

### Improvements
- Added **Band view in current listener map** which is easier to see where listeners are currently tuned ('Show Map' at the bottom of the web UI)
- Removed **Log message every time a banned IP tries to access** as it caused a lot of noise

### In Progress (Coming Soon)
- CW Skimmer (SkimSrv) as a Docker container (thanks to K1RA for making me aware this was possible)

## Version 0.1.42

### New Features
- Added **Live Listener Map** with a 'Show Map' button in the Active Channels section 
- Added **FT2 Decoding** using WSJT-X Improved implementation. Existing installations will need to add a decoder manually for each band due to how config key merges work
- Added **Voice Announcements** for Frequency and Mode changes. Button is the megaphone next to the 10m band button. Mainly designed for accessibility and requires Chrome or Edge
- Added **Real-Time Speech To Text** transcription and translation to and from multiple languages. Contact me directly if interested (I have a hosted version or you need a GPU)
- Added **IQ Recorder** with automated scheduling. Stand alone desktop application available from the https://ubersdr.org website

### Improvements
- Added **Signal data for recordings** when recording audio the ZIP now also contains power data, once per second, in CSV format
- Changed **SSB maximum bandwidth** to 6 KHz for ESSB listening
- Migrated **FT2/4/8 decoding** from WAV file record -> jt9 processing model to purely in-memory using a circular buffer and IPC. WSPR still uses WAV -> wsprd. This is how WSJT-X does it.

### In Progress (Coming Soon)
- RMNoise.com integration for SSB & CW noise reduction
- CW Skimmer (SkimSrv) as a Docker container (thanks to K1RA for making me aware this was possible)

## Version 0.1.41

### New Features
- Added **SpinTheDial.live** dedicated website which is meant as a bit of fun to find voice activity
- Added **Signal Data** now read from audio packets rather than spectrum
- Added **Example Popup JS** in Admin -> Config -> Server -> Custom Head HTML
- Added **Local Bookmarks** so users can save their own bookmarks (import and export supported)
- Improved **Voice Activity** detection logic - still not perfect but seems better
- Improved **Spectral Data** processing logic to multi-thread architechture
- Improved **Session Activity** API response time in admin (for >50 simultaneous listeners)

### Bug Fixes
- Various tuning issues where the spectrum didn't readjust (still work in progress)
- Caddy container now runs Docker Init so wait() is called for child processes (issue with zombies)

### In Progress (Coming Soon)
- CW Skimmer (SkimSrv) as a Docker container (thanks to K1RA for making me aware this was possible)
- FT2 Decoder / Skimmer

## Version 0.1.40

### New Features
- Added **Extension** for FT8/F4 Decoder for web users (FT8 only just now)

### Bug Fixes
- Single thread performance issue for spectrum (waterfall) pipeline fixed (when 50+ users)
- Admin API/interface client IP resolution issues (and disabled IPv6 on host as it breaks Docker DNAT)

## Version 0.1.39

### New Features
- Added **Extensions** for WEFAX/NAVTEX/Generic FSK
- Added **Extension** for SSTV though known issue with alignment so work in progress
- Added **Voice Activity** scanner to find active SSB phone activity

### Bug Fixes
- Elevation for some rotators being set to azimuth value which failed in rotctld


## Version 0.1.38

### New Features
- Added **Release notes** in version footer of admin interface
- Added **Listener Map** showing sessions by location at /session_stats.html
- Added **Host terminal access** with tmux sessions
- Added **Admin IP address allow list** to restrict admin access
- Implemented **Rotctld (Rotator Control) wizard** for easier rotator setup
- Added **FFTW Wisdom generation wizard** for optimised FFT performance
- Integrated **GeoIP lookups** for location-based features
- Added **Decoder execution time clamping** for FT8/FT4/WSPR decoders
- Added **MCP Proof of Concept** optional MCP endpoint for AI agents

### Bug Fixes
- Fixed waterfall underlapping frequency notches
- Corrected waterfall height inconsistency when spectrum is enabled
- Set maximum wrapping width for start overlay description/map
