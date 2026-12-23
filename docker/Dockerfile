# Multi-stage build for ka9q_ubersdr on Ubuntu 24.04
FROM golang:1.26-bookworm AS builder

# Install build dependencies for Opus and JS bundling (esbuild)
RUN apt-get update && apt-get install -y \
    libopus-dev \
    libopusfile-dev \
    pkg-config \
    esbuild \
    curl \
    unzip \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /build

# Copy go mod files first for better caching
COPY go.mod go.sum ./
RUN go mod download

# The vendored libopus, built static for this architecture -- see
# tools/build-opus.sh, and third_party/opus/UBERSDR.md for why. Before the rest
# of the source so that it is rebuilt only when the library itself changes.
COPY third_party/opus ./third_party/opus
COPY tools/build-opus.sh ./tools/build-opus.sh
RUN tools/build-opus.sh /opt/opus

# Copy the entire project
COPY . .

# Ensure go.sum is up to date with dependencies
RUN go mod tidy

# Build ka9q_ubersdr. On amd64 for x86-64-v3 (AVX2, FMA), which install-hub.sh
# has long required and the ka9q-radio image now needs too; a CPU without it gets
# Go's own clear refusal at start. Go ignores GOAMD64 when building for arm64.
ENV GOAMD64=v3
# Link the vendored libopus above rather than the system one. nolibopusfile
# drops the binding's opusfile half, which nothing here uses and which would
# otherwise link the system libopus in as well.
ENV PKG_CONFIG_PATH=/opt/opus/lib/pkgconfig
RUN make GO_TAGS="opus nolibopusfile"

# Runtime stage
FROM ubuntu:24.04

# Prevent interactive prompts
ENV DEBIAN_FRONTEND=noninteractive

# Build argument for target architecture (set automatically by docker buildx)
ARG TARGETARCH

# Install runtime dependencies including yq for YAML merging, WSJT-X, libopus, and js8 dependencies.
#
# The DRM decoder (/opt/ubersdr-drm/ubersdr-drm) needs three of these:
#   libfftw3-double3 - it links libfftw3.so.3; libfftw3-single3 above is the
#                      float build (libfftw3f.so.3) and does NOT satisfy it
#   libfdk-aac2      - linked, so the binary will not start without it
#   libfaad2         - provides libfaad_drm.so.2, dlopen'd at startup and the
#                      codec that actually decodes DRM AAC. Without it the
#                      decoder runs and locks but emits pure silence.
# libopus0 (already listed) is dlopen'd for DRM Opus services.
RUN apt-get update && apt-get install -y \
    ca-certificates \
    wget \
    unzip \
    iproute2 \
    libsamplerate0 \
    libopus0 \
    libopusfile0 \
    libqt5core5t64 \
    libqt5gui5t64 \
    libqt5widgets5t64 \
    libqt5network5t64 \
    libqt5multimedia5 \
    libqt5serialport5 \
    libqt6core6t64 \
    libqt6network6t64 \
    libasound2t64 \
    libcurl4t64 \
    libfftw3-single3 \
    libfftw3-bin \
    libgfortran5 \
    libfftw3-double3 \
    libfdk-aac2 \
    libfaad2 \
    sqlite3 \
    && wget https://github.com/mikefarah/yq/releases/latest/download/yq_linux_${TARGETARCH} -O /usr/bin/yq \
    && chmod +x /usr/bin/yq \
    && wget https://github.com/madpsy/ubersdr-js8call/releases/download/latest/js8_${TARGETARCH} -O /usr/bin/js8 \
    && chmod +x /usr/bin/js8 \
    && if [ "${TARGETARCH}" = "arm64" ]; then WSJTX_ARCH=aarch64; else WSJTX_ARCH=x86_64; fi \
    && wget https://github.com/madpsy/ubersdr_wsprd/releases/latest/download/jt9-linux-${WSJTX_ARCH} -O /usr/bin/jt9 \
    && wget https://github.com/madpsy/ubersdr_wsprd/releases/latest/download/wsprd-linux-${WSJTX_ARCH} -O /usr/bin/wsprd \
    && chmod +x /usr/bin/jt9 /usr/bin/wsprd \
    # M0LTE wsprd build, installed alongside stock wsprd and used when
    # decoder.wsprd_m0lte_mode is enabled
    && if [ "${TARGETARCH}" = "arm64" ]; then \
         wget https://github.com/M0LTE/wsjtx/releases/download/v3.0.2-m0lte-36b4635/wsjtx-3.0.2-m0lte-36b4635-linux-aarch64.deb -O /tmp/wsprd-m0lte.deb; \
       else \
         wget https://github.com/M0LTE/wsjtx/releases/download/v3.0.2-m0lte-36b4635/wsjtx-3.0.2-m0lte-36b4635-linux-x86_64.deb -O /tmp/wsprd-m0lte.deb; \
       fi \
    && dpkg-deb -x /tmp/wsprd-m0lte.deb /tmp/wsprd-m0lte-extract \
    && cp /tmp/wsprd-m0lte-extract/usr/bin/wsprd /usr/bin/wsprd-m0lte \
    && chmod +x /usr/bin/wsprd-m0lte \
    && rm -rf /tmp/wsprd-m0lte.deb /tmp/wsprd-m0lte-extract \
    && wget https://github.com/madpsy/jt9-decode/releases/download/1.1.0/jt9_decode_${TARGETARCH} -O /usr/local/bin/jt9_decode \
    && chmod +x /usr/local/bin/jt9_decode \
    && wget https://github.com/madpsy/ka9q_ubersdr/releases/download/latest/cw-decoder_${TARGETARCH} -O /usr/local/bin/cw-decoder \
    && chmod +x /usr/local/bin/cw-decoder \
    && if [ "${TARGETARCH}" = "arm64" ]; then \
         wget https://github.com/madpsy/ka9q_ubersdr/releases/download/latest/piQtSoundModem64 -O /usr/local/bin/QtSoundModem; \
       else \
         wget https://github.com/madpsy/ka9q_ubersdr/releases/download/latest/QtSoundModem64 -O /usr/local/bin/QtSoundModem; \
       fi \
    && chmod +x /usr/local/bin/QtSoundModem \
    && mkdir -p /opt/freedv \
    && wget https://github.com/madpsy/ubersdr_freedv/releases/download/latest/freedv_${TARGETARCH}.zip -O /tmp/freedv.zip \
    && unzip /tmp/freedv.zip -d /opt/freedv \
    && chmod +x /opt/freedv/freedv-ka9q \
    && rm /tmp/freedv.zip \
    && mkdir -p /opt/ubersdr-drm \
    && wget https://github.com/madpsy/ubersdr-drm/releases/download/1.0.0/ubersdr-drm_${TARGETARCH} -O /opt/ubersdr-drm/ubersdr-drm \
    && chmod +x /opt/ubersdr-drm/ubersdr-drm \
    # The WWV/WWVH/WWVB time-code decoder. The arch suffix is kept on the
    # installed name rather than stripped, so the clock extension resolves it
    # with runtime.GOARCH; it needs no libraries beyond the libstdc++ already
    # here, and is built against this same ubuntu:24.04.
    && mkdir -p /opt/ubersdr-clock \
    && wget https://github.com/madpsy/ubersdr-clock/releases/download/latest/ubersdr-clock_${TARGETARCH} -O /opt/ubersdr-clock/ubersdr-clock_${TARGETARCH} \
    && chmod +x /opt/ubersdr-clock/ubersdr-clock_${TARGETARCH} \
    # The HD Radio (NRSC-5) AM decoder. Arch suffix kept, as for the clock;
    # nrsc5, FAAD2 and FFTW are linked in, so it needs only libc and libm.
    && mkdir -p /opt/ubersdr-hdradio \
    && wget https://github.com/madpsy/ubersdr-hdradio/releases/download/latest/ubersdr-hdradio_${TARGETARCH} -O /opt/ubersdr-hdradio/ubersdr-hdradio_${TARGETARCH} \
    && chmod +x /opt/ubersdr-hdradio/ubersdr-hdradio_${TARGETARCH} \
    && rm -rf /var/lib/apt/lists/*

# Ubuntu's security updates. A step of its own because the one above is cached
# for as long as its text is unchanged, which left packages at whatever was
# current when it was last edited. docker.sh passes today's date, so this runs
# once a day and the decoders above are not downloaded again for it.
ARG APT_UPGRADE_DATE=unset
RUN echo "Security updates as of ${APT_UPGRADE_DATE}" \
    && apt-get update \
    && apt-get upgrade -y \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy pre-built binary from builder
COPY --from=builder /build/ka9q_ubersdr /usr/local/bin/ka9q_ubersdr
RUN chmod +x /usr/local/bin/ka9q_ubersdr

# Copy static files (part of the build, not a volume)
COPY --from=builder /build/static ./static

# Copy frontend-pages.json — read by the backend at runtime to build the merged
# pages menu. It is NOT served as a public web asset (the /api/pages-menu endpoint
# merges it with custom-links.json and serves the result).
COPY --from=builder /build/frontend-pages.json ./frontend-pages.json

# Copy kiwi directory for KiwiSDR web interface
COPY --from=builder /build/kiwi ./kiwi

# Copy websdr directory for WebSDR web interface
COPY --from=builder /build/websdr ./websdr

# Copy the blocked-range announcements (audio/blocked-*.wav), read from the
# working directory at startup. Not a volume and not under /app/config: they are
# part of the build like static/ is, and a blocked range with no announcement
# serves the band normally, so a missing directory here would silently turn the
# feature off. See audio_blocked.go.
COPY --from=builder /build/audio ./audio

# Copy example configuration files to /etc/ka9q_ubersdr (not affected by volume mounts)
COPY --from=builder /build/config/config.yaml.example /etc/ka9q_ubersdr/config.yaml.example
COPY --from=builder /build/config/bands.yaml.example /etc/ka9q_ubersdr/bands.yaml.example
COPY --from=builder /build/config/bookmarks.yaml.example /etc/ka9q_ubersdr/bookmarks.yaml.example
COPY --from=builder /build/config/extensions.yaml.example /etc/ka9q_ubersdr/extensions.yaml.example
COPY --from=builder /build/config/decoder.yaml.example /etc/ka9q_ubersdr/decoder.yaml.example
COPY --from=builder /build/config/cwskimmer.yaml.example /etc/ka9q_ubersdr/cwskimmer.yaml.example
COPY --from=builder /build/config/rotator_schedule.yaml.example /etc/ka9q_ubersdr/rotator_schedule.yaml.example
COPY --from=builder /build/config/addons.yaml.example /etc/ka9q_ubersdr/addons.yaml.example
COPY --from=builder /build/config/ui.yaml.example /etc/ka9q_ubersdr/ui.yaml.example
COPY --from=builder /build/config/notifications.yaml.example /etc/ka9q_ubersdr/notifications.yaml.example
COPY --from=builder /build/config/custom-links.json.example /etc/ka9q_ubersdr/custom-links.json.example

# Copy CTY directory with cty.dat file
COPY --from=builder /build/cty /etc/ka9q_ubersdr/cty

# Copy Natural Earth country boundary dataset for Maidenhead → country lookup
COPY --from=builder /build/natural_earth /etc/ka9q_ubersdr/natural_earth

# Copy GeoIP databases (licence.txt is excluded via .dockerignore)
COPY --from=builder /build/geoip ./geoip

# Copy entrypoint script
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Database check and repair, run by ~/ubersdr/repair-database.sh on the host
# in a one-off container while the receiver is stopped
COPY docker/repair-database.sh /usr/local/bin/repair-database
RUN chmod +x /usr/local/bin/repair-database

# Expose default ports
# 8080 - Web interface (as configured in config.yaml)
# 8073 - KiwiSDR protocol compatibility (if enabled in config)
# 8901 - WebSDR protocol compatibility (if enabled in config)
# 6926 - Addon → MQTT ingest (sdr-network only — deliberately NOT published in
#        docker-compose.yml; addons reach it as http://ubersdr:6926)
EXPOSE 8080/tcp
EXPOSE 8073/tcp
EXPOSE 8901/tcp
EXPOSE 6926/tcp

# Environment variables
ENV TZ=UTC

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://localhost:8080/ || exit 1

# Use entrypoint script to handle configuration
ENTRYPOINT ["/entrypoint.sh"]

# Default command
CMD ["ka9q_ubersdr"]