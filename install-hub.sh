#!/bin/bash

# Exit on error
set -e

# Prevent running with sudo (breaks $HOME detection); native root is allowed
if [ -n "$SUDO_USER" ]; then
    echo "Error: Do not run this script with sudo. Run it directly as your user:" >&2
    echo "  bash install-hub.sh" >&2
    exit 1
fi

# Determine the actual user (works in both interactive and cron contexts)
if [ -n "$SUDO_USER" ]; then
    # Script was called with sudo
    ACTUAL_USER="$SUDO_USER"
elif [ -n "$USER" ] && [ "$USER" != "root" ]; then
    # USER is set and not root
    ACTUAL_USER="$USER"
else
    # Fallback: get the user who owns the script's parent process
    ACTUAL_USER=$(ps -o user= -p $PPID)
fi

# Get the actual home directory for this user
ACTUAL_HOME=$(getent passwd "$ACTUAL_USER" | cut -d: -f6)
ACTUAL_HOSTNAME="$(hostname)"

# Export for use throughout the script
export ACTUAL_USER
export ACTUAL_HOME
export ACTUAL_HOSTNAME

# Only one update may run at a time. The auto-update cron job fires every minute
# and starts a new run whenever updater/latest exists, and that file can reappear
# while a run is in progress: "apt upgrade" below can restart the Docker daemon,
# which brings the old UberSDR container back up, and its startup version check
# writes the file again. Two overlapping runs recreate the same containers at
# once and leave addons broken. The lock is released automatically when this
# process exits, however it exits.
UPDATE_LOCK_FILE="$ACTUAL_HOME/.ubersdr-update.lock"
if command -v flock >/dev/null 2>&1 && { exec 9>>"$UPDATE_LOCK_FILE"; } 2>/dev/null; then
    if ! flock -n 9; then
        echo "Another UberSDR update is already running - exiting without doing anything."
        exit 0
    fi
else
    echo "Warning: could not take the update lock ($UPDATE_LOCK_FILE). Continuing without it." >&2
fi

# Delete the update trigger. Called once the old UberSDR container is down, so
# anything it wrote while this run was in progress cannot start another update.
clear_update_trigger() {
    sudo rm -f "$ACTUAL_HOME/ubersdr/updater/latest" || true
}

# Detect system architecture
ARCH=$(uname -m)
case "$ARCH" in
    x86_64)
        ARCH_SUFFIX="amd64"
        ;;
    aarch64|arm64)
        ARCH_SUFFIX="arm64"
        ;;
    *)
        echo "Error: Unsupported architecture: $ARCH"
        echo "Supported architectures: x86_64 (amd64), aarch64/arm64"
        exit 1
        ;;
esac

# Print detected user context
echo "=== Detected User Context ==="
echo "User: $ACTUAL_USER"
echo "Home: $ACTUAL_HOME"
echo "Hostname: $ACTUAL_HOSTNAME"
echo "Architecture: $ARCH ($ARCH_SUFFIX)"
echo

# Parse command line arguments
IGNORE_RX888=0
IGNORE_PORTS=0
IGNORE_AVX2=0
FORCE_COMPOSE=0
GENERATE_WISDOM=0
HL2_IF=""
WEB888_IF=""
for arg in "$@"; do
    case $arg in
        --ignore-rx888)
            IGNORE_RX888=1
            shift
            ;;
        --ignore-ports)
            IGNORE_PORTS=1
            shift
            ;;
        --ignore-avx2)
            IGNORE_AVX2=1
            shift
            ;;
        --force-compose)
            FORCE_COMPOSE=1
            shift
            ;;
        --generate-wisdom)
            GENERATE_WISDOM=1
            shift
            ;;
        --hl2=*)
            HL2_IF="${arg#--hl2=}"
            shift
            ;;
        --web888=*)
            WEB888_IF="${arg#--web888=}"
            shift
            ;;
        *)
            echo "Error: Unknown argument: $arg"
            echo "Valid arguments:"
            echo "  --ignore-rx888      Skip RX888 device detection"
            echo "  --ignore-ports      Skip port availability checks"
            echo "  --ignore-avx2       (no effect: on amd64 the images need AVX2)"
            echo "  --force-compose     Force overwrite of docker-compose.yml"
            echo "  --generate-wisdom   Generate FFTW wisdom file (slow)"
            echo "  --hl2=INTERFACE     Use a Hermes-Lite 2 on its own network port INTERFACE"
            echo "                      instead of an RX888"
            echo "  --web888=INTERFACE  Use a Web-888 on its own network port INTERFACE instead of"
            echo "                      an RX888"
            exit 1
            ;;
    esac
done

# A radio on a network port of its own instead of an RX888 on USB: a Hermes-Lite 2
# (--hl2=INTERFACE) or a Web-888 (--web888=INTERFACE). RADIO_KEY is radiod's name for it.
if [ -n "$HL2_IF" ] && [ -n "$WEB888_IF" ]; then
    echo "Error: --hl2 and --web888 can't be used together: UberSDR runs on one receiver."
    exit 1
fi
RADIO_IF="" RADIO_KEY="" RADIO_NAME=""
if [ -n "$HL2_IF" ]; then
    RADIO_IF=$HL2_IF RADIO_KEY=hl2 RADIO_NAME="Hermes-Lite 2"
elif [ -n "$WEB888_IF" ]; then
    RADIO_IF=$WEB888_IF RADIO_KEY=web888 RADIO_NAME="Web-888"
fi

# The amd64 images (UberSDR and ka9q-radio) are built for x86-64-v3: AVX2 and FMA.
# A CPU without AVX2 cannot run them, so stop before anything is pulled: an existing
# install then keeps running the images it already has instead of being updated into
# ones that die at start. This runs on every update too (the cron job fetches this
# script), which is why it is here and not only in the first-install checks below.
if [ "$(uname -m)" = x86_64 ] && ! grep -qw avx2 /proc/cpuinfo; then
    echo "Error: this CPU has no AVX2. UberSDR's amd64 images need it (x86-64-v3)."
    echo "       $(sed -n 's/^model name[^:]*: //p' /proc/cpuinfo | head -1)"
    echo "       Nothing was changed: an existing install keeps its current images."
    sleep 0.1
    exit 1
fi

# Print active options
if (( IGNORE_RX888 || IGNORE_PORTS || IGNORE_AVX2 || FORCE_COMPOSE || GENERATE_WISDOM )) || [ -n "$RADIO_IF" ]; then
    echo "=== Active Options ==="
    (( IGNORE_RX888 )) && echo "  Ignoring RX888 device check"
    (( IGNORE_PORTS )) && echo "  Ignoring port availability checks"
    (( IGNORE_AVX2 )) && echo "  --ignore-avx2 has no effect: on amd64 the images need AVX2"
    (( FORCE_COMPOSE )) && echo "  Forcing docker-compose.yml overwrite"
    (( GENERATE_WISDOM )) && echo "  Will generate FFTW wisdom file"
    [ -n "$RADIO_IF" ] && echo "  $RADIO_NAME on $RADIO_IF instead of an RX888"
    echo
fi

# A Hermes-Lite 2 and a Web-888 stream nearly a gigabit a second, so each needs a
# network port of its own. Refuse a port that carries this machine's own network:
# setting it up for the radio would cut the machine off.
if [ -n "$RADIO_IF" ]; then
    if [ ! -e "/sys/class/net/$RADIO_IF" ] || [ "$RADIO_IF" = lo ]; then
        echo "Error: --$RADIO_KEY=$RADIO_IF: there is no network interface $RADIO_IF."
        echo "Interfaces: $(ls /sys/class/net | grep -v '^lo$' | tr '\n' ' ')"
        exit 1
    fi
    if ip -4 route show default | grep -qw "dev $RADIO_IF"; then
        echo "Error: --$RADIO_KEY=$RADIO_IF: $RADIO_IF carries this machine's default route. The radio needs"
        echo "a port of its own (a second network port, or a USB gigabit adapter)."
        exit 1
    fi
    # Link-local 169.254.x.y addresses are the radio link's own (this script sets 169.254.1.1).
    RADIO_IF_ADDR=$(ip -4 -o addr show dev "$RADIO_IF" | awk '{print $4}' | grep -v '^169\.254\.' | head -1)
    if [ -n "$RADIO_IF_ADDR" ]; then
        echo "Error: --$RADIO_KEY=$RADIO_IF: $RADIO_IF has a network address ($RADIO_IF_ADDR)."
        echo "The radio needs a port of its own, with nothing else on it."
        exit 1
    fi
fi

# Extract port mappings from docker-compose.yml
extract_ubersdr_ports() {
    local compose_file="$1"

    # Return defaults if file doesn't exist
    if [ ! -f "$compose_file" ]; then
        echo "8080 8073"
        return
    fi

    # Extract both ports from the ubersdr service section
    local ubersdr_port=$(grep -A 20 "^  ubersdr:" "$compose_file" | \
        grep -E "^\s*-\s*[0-9]+:8080" | \
        sed -E 's/.*- ([0-9]+):8080.*/\1/' | head -1)

    local kiwi_port=$(grep -A 20 "^  ubersdr:" "$compose_file" | \
        grep -E "^\s*-\s*[0-9]+:8073" | \
        sed -E 's/.*- ([0-9]+):8073.*/\1/' | head -1)

    # Use defaults if extraction failed
    echo "${ubersdr_port:-8080} ${kiwi_port:-8073}"
}

# Restore custom port mappings in docker-compose.yml
restore_ubersdr_ports() {
    local compose_file="$1"
    local ubersdr_port="$2"
    local kiwi_port="$3"

    # Only modify if ports differ from defaults
    if [ "$ubersdr_port" != "8080" ]; then
        sed -i "s/- 8080:8080/- ${ubersdr_port}:8080/" "$compose_file"
        echo "  Restored UberSDR port: $ubersdr_port"
    fi

    if [ "$kiwi_port" != "8073" ]; then
        sed -i "s/- 8073:8073/- ${kiwi_port}:8073/" "$compose_file"
        echo "  Restored KiwiSDR port: $kiwi_port"
    fi
}

echo "=== UberSDR Docker Hub Installation Script ==="
echo

INSTALLED_MARKER="$ACTUAL_HOME/ubersdr/installed"
FRESH_INSTALL=0

# Check if this is a fresh installation
if [ ! -f "$INSTALLED_MARKER" ]; then
    FRESH_INSTALL=1

    # Refuse to run as root on a fresh install — this script uses sudo internally
    # and relies on $SUDO_USER / $USER to identify the real user for home directory
    # setup. Running directly as root breaks that detection and would install files
    # into /root instead of the intended user's home directory.
    if [ "$EUID" -eq 0 ]; then
        echo "Error: Do not run this script as root for a fresh installation."
        echo "Run it as your normal user — it will prompt for sudo when needed:"
        echo "  bash install-hub.sh"
        exit 1
    fi

    echo "Running pre-flight checks..."
    echo

    ports=(80 443 8080 8073 8901)
    VENDOR=04b4
    VALID_PRODUCTS=(00f1 00f3)

    ports_in_use=0
    rx_found=0
    rx_in_use=0
    vendor_found=0
    avx2_found=0

    # --- AVX2 CPU extension check ---
    # --ignore-avx2 no longer skips this: the amd64 images need AVX2 (see above).
    if [ "$ARCH_SUFFIX" != "amd64" ]; then
        echo "AVX2 CPU extension check skipped (not applicable on $ARCH)"
        avx2_found=1  # Not required on non-amd64 architectures
    else
        if grep -q avx2 /proc/cpuinfo; then
            echo "AVX2 CPU extension found"
            avx2_found=1
        else
            echo "AVX2 CPU extension not found - your CPU is likely too old"
        fi
    fi

    # --- Port checks (show output regardless) ---
    if (( IGNORE_PORTS )); then
        echo "Port checks skipped (--ignore-ports)"
    else
        for p in "${ports[@]}"; do
            if ss -ltnH "( sport = :$p )" | grep -q .; then
                echo "Port $p in use"
                ((ports_in_use++)) || true
            else
                echo "Port $p free"
            fi
        done
    fi

    # --- RX888 check (sysfs, no lsusb) ---
    if [ -n "$RADIO_IF" ]; then
        echo "RX888 device check skipped ($RADIO_NAME on $RADIO_IF)"
        rx_found=1
        vendor_found=1
    elif (( IGNORE_RX888 )); then
        echo "RX888 device check skipped (--ignore-rx888)"
        rx_found=1  # Pretend it was found
        vendor_found=1
    else
        # Temporarily disable exit on error for the USB device check
        set +e
        for d in /sys/bus/usb/devices/*; do
            # Skip if glob didn't match or files don't exist
            [[ -e "$d" ]] || continue
            [[ -f "$d/idVendor" && -f "$d/idProduct" ]] || continue

            device_vendor=$(<"$d/idVendor")
            device_product=$(<"$d/idProduct")

            if [[ "$device_vendor" == "$VENDOR" ]]; then
                vendor_found=1
                # Check if product ID matches any valid product
                product_match=0
                for valid_product in "${VALID_PRODUCTS[@]}"; do
                    if [[ "$device_product" == "$valid_product" ]]; then
                        product_match=1
                        break
                    fi
                done

                if (( product_match )); then
                    rx_found=1
                    echo "RX888 device found (vendor: $device_vendor, product: $device_product)"
                else
                    echo "Warning: Device with correct vendor ID ($device_vendor) found, but product ID ($device_product) doesn't match expected values (${VALID_PRODUCTS[*]})"
                    rx_found=1  # Still consider it found since vendor matches
                fi

                # Check if the device is already in use by another process
                dev_node=$(printf "/dev/bus/usb/%03d/%03d" "$(cat "$d/busnum")" "$(cat "$d/devnum")")
                if [[ -e "$dev_node" ]]; then
                    using_pid=$(fuser "$dev_node" 2>/dev/null || true)
                    if [[ -n "$using_pid" ]]; then
                        using_proc=$(ps -p "$using_pid" -o comm= 2>/dev/null || echo "unknown")
                        echo "RX888 device is already in use by process '$using_proc' (PID $using_pid)"
                        rx_in_use=1
                    else
                        echo "RX888 device is available (not in use)"
                    fi
                fi

                break
            fi
        done
        # Re-enable exit on error
        set -e

        if (( rx_found )); then
            if (( vendor_found == 0 )); then
                echo "RX888 device not found (vendor ID mismatch)"
            fi
        else
            echo "RX888 device not found"
        fi
    fi

    # --- Decide exit code ---
    # Exit 1 if any ports are in use OR RX888 missing/busy OR AVX2 missing
    if (( ports_in_use > 0 || rx_found == 0 || rx_in_use == 1 || avx2_found == 0 )); then
        echo
        echo "Pre-flight checks failed. Installation cannot continue."
        if (( ports_in_use > 0 )); then
            echo "Error: One or more required ports are in use."
            echo "Hint: Use --ignore-ports to skip this check."
        fi
        if (( rx_found == 0 )); then
            echo "Error: RX888 MKII not detected."
            echo "Hint: Use --ignore-rx888 to skip this check."
        fi
        if (( rx_in_use == 1 )); then
            echo "Error: RX888 is already in use by another process. Stop it before installing."
            echo "Hint: Use --ignore-rx888 to skip this check."
        fi
        if (( avx2_found == 0 )); then
            echo "Error: CPU does not support AVX2 extension, which the amd64 images need."
        fi
        echo
        # Ensure output is flushed before exit when piped
        sleep 0.1
        exit 1
    fi

    echo
    echo "Pre-flight checks passed!"
    echo
fi

# Install dependencies
echo "Installing dependencies..."
# Nothing below may stop to ask a question. "-y" only answers apt itself:
# needrestart (the full-screen "Pending kernel upgrade" box) and packages' own
# debconf questions need DEBIAN_FRONTEND, and dpkg's "keep your modified config
# file?" needs the --force-conf options (keep the local file). The variable is set
# through env because sudo drops it from the caller's environment.
apt_quiet() {
    sudo env DEBIAN_FRONTEND=noninteractive apt \
        -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@"
}
sudo apt update
apt_quiet upgrade -y
apt_quiet install -y sudo nano cron chrony libfftw3-bin libwebsockets19t64 ssh tmux btop htop jq

# Configure chrony. The first line marks a config we have already installed, so
# re-runs leave it (and any local edits below that line) alone.
CHRONY_CONF=/etc/chrony/chrony.conf
CHRONY_MARKER="# ubersdr-ntp configuration"
if [ "$(head -n 1 "$CHRONY_CONF" 2>/dev/null)" = "$CHRONY_MARKER" ]; then
    echo "chrony already configured for ubersdr-ntp - leaving $CHRONY_CONF unchanged."
else
    echo "Configuring chrony..."
    sudo tee "$CHRONY_CONF" > /dev/null <<'EOF'
# ubersdr-ntp configuration

# Local ubersdr-ntp source
server 127.0.0.1 iburst minpoll 4 maxpoll 6

# Cloudflare NTP fallback/reference source
server time.cloudflare.com iburst

# Allow large corrections to be stepped at any time
makestep 0.1 -1

# Clock drift
driftfile /var/lib/chrony/chrony.drift

# Measurement history
dumpdir /var/lib/chrony

# Hardware timestamping
hwtimestamp *

# Don't serve NTP
# No "allow" directive

# Keep RTC synchronized
rtcsync

# Only one source is required
minsources 1
EOF
    sudo systemctl restart chrony
fi

# Disable IPv6 on the external interface to prevent Docker NAT issues with client
# IP detection. When IPv6 clients connect to IPv4-only Docker containers, the kernel
# performs NAT translation which causes the container to see the Docker gateway IP
# instead of the real client IP. Disabling IPv6 on the external interface forces all
# inbound connections to use IPv4 while leaving Docker's internal bridge networking
# (docker0, br-*) and ip6tables fully functional on the host.
#
# If IPv6 is already globally disabled (net.ipv6.conf.all.disable_ipv6) we leave it
# alone - it achieves the same goal and changing it could break existing setups.
echo "Configuring IPv6 settings..."
if grep -q "^net.ipv6.conf.all.disable_ipv6" /etc/sysctl.conf; then
    echo "IPv6 already globally disabled in sysctl.conf - leaving existing configuration."
else
    # Detect the default-route interface (the one Docker publishes ports on).
    # Using a per-interface key avoids the kernel-wide override that
    # net.ipv6.conf.all.disable_ipv6 applies, which breaks ip6tables on some
    # boards (e.g. Rock 5 / aarch64).
    DEFAULT_IFACE=$(ip route show default | awk '/default/ {print $5; exit}')

    if [ -z "$DEFAULT_IFACE" ]; then
        echo "Warning: Could not detect default network interface. Skipping IPv6 configuration."
    else
        SYSCTL_KEY="net.ipv6.conf.${DEFAULT_IFACE}.disable_ipv6"
        if ! grep -q "^${SYSCTL_KEY}" /etc/sysctl.conf; then
            echo "Disabling IPv6 on external interface $DEFAULT_IFACE for proper client IP detection..."
            echo "${SYSCTL_KEY} = 1" | sudo tee -a /etc/sysctl.conf > /dev/null
            sudo sysctl -w "${SYSCTL_KEY}=1" > /dev/null 2>&1
            echo "IPv6 disabled on $DEFAULT_IFACE."
        else
            echo "IPv6 already disabled on $DEFAULT_IFACE in sysctl.conf."
        fi
    fi
fi

# Increase UDP receive buffer maximum to prevent packet loss at high IQ throughput.
# The default rmem_max (208 KB) is silently used as a cap even when applications
# request larger buffers (ubersdr requests 32 MB via SetReadBuffer). At ~130 Mbps
# of IQ multicast traffic the 208 KB buffer fills in ~12 ms, causing kernel-level
# UDP drops that stutter ALL audio sessions simultaneously. 128 MB gives ~8 seconds
# of headroom and eliminates the drops.
echo "Configuring UDP receive buffer size..."
if ! grep -q "^net.core.rmem_max" /etc/sysctl.conf; then
    echo "Setting net.core.rmem_max=134217728 (128 MB) for high-throughput IQ streaming..."
    echo "net.core.rmem_max = 134217728" | sudo tee -a /etc/sysctl.conf > /dev/null
    sudo sysctl -w net.core.rmem_max=134217728 > /dev/null 2>&1
    echo "UDP receive buffer maximum set to 128 MB."
else
    # Update the value in sysctl.conf in case it was set to a lower value previously.
    sudo sed -i 's/^net\.core\.rmem_max\s*=.*/net.core.rmem_max = 134217728/' /etc/sysctl.conf
    echo "net.core.rmem_max updated to 128 MB in sysctl.conf."
    # Also apply the new value immediately without requiring a reboot.
    sudo sysctl -w net.core.rmem_max=134217728 > /dev/null 2>&1
fi

# Install Docker if not already installed
if command -v docker &> /dev/null; then
    echo "Docker is already installed, skipping installation..."
else
    echo "Installing Docker..."
    curl -sSL https://get.docker.com/ | sh
fi

# Install yq v4 for YAML-aware docker-compose merging
# Failure is non-fatal - merge will be skipped if yq is unavailable
YQ_BIN="/usr/local/bin/yq"
YQ_AVAILABLE=0

if [ -x "$YQ_BIN" ] && "$YQ_BIN" --version 2>&1 | grep -q "version v4"; then
    echo "yq v4 already installed."
    YQ_AVAILABLE=1
else
    echo "Installing yq v4..."
    if wget -qO /tmp/yq_download \
        "https://github.com/mikefarah/yq/releases/latest/download/yq_linux_${ARCH_SUFFIX}" 2>/dev/null; then
        sudo mv /tmp/yq_download "$YQ_BIN"
        sudo chmod +x "$YQ_BIN"
        echo "yq v4 installed successfully."
        YQ_AVAILABLE=1
    else
        rm -f /tmp/yq_download
        echo "Warning: Failed to download yq v4. New container merging will be skipped."
    fi
fi

# Add current user to docker and sudo groups
if groups $ACTUAL_USER | grep -q '\bdocker\b'; then
    echo "User $ACTUAL_USER is already in the docker group."
else
    echo "Adding user $ACTUAL_USER to the docker group..."
    sudo usermod -aG docker $ACTUAL_USER
    echo "User added to docker group."
fi

if groups $ACTUAL_USER | grep -q '\bsudo\b'; then
    echo "User $ACTUAL_USER is already in the sudo group."
else
    echo "Adding user $ACTUAL_USER to the sudo group..."
    sudo usermod -aG sudo $ACTUAL_USER
    echo "User added to sudo group."
fi

# Configure passwordless sudo for sudo group
echo "Configuring passwordless sudo..."
if sudo grep -q "^%sudo.*NOPASSWD:ALL" /etc/sudoers; then
    echo "Passwordless sudo already configured for sudo group."
else
    # Replace existing %sudo line with NOPASSWD version
    # Use sed to safely modify the sudoers file via visudo
    sudo sed -i 's/^%sudo\s\+ALL=(ALL:ALL)\s\+ALL$/%sudo\tALL=(ALL:ALL) NOPASSWD:ALL/' /etc/sudoers
    echo "Passwordless sudo configured for sudo group."
fi

# Fetch and run the mDNS installation script
echo "Running UberSDR mDNS installation script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/install-ubersdr-mdns.sh | sudo bash

# Install HPSDR bridge binary
echo "Installing UberSDR HPSDR bridge..."
if curl -fsSL https://github.com/madpsy/ka9q_ubersdr/releases/download/latest/ubersdr-hpsdr-bridge_${ARCH_SUFFIX} -o /tmp/ubersdr-hpsdr-bridge 2>/dev/null; then
    sudo mv /tmp/ubersdr-hpsdr-bridge /usr/local/bin/ubersdr-hpsdr-bridge
    sudo chmod +x /usr/local/bin/ubersdr-hpsdr-bridge
    echo "HPSDR bridge binary installed successfully."

    # Install systemd service
    if [ -f /etc/systemd/system/ubersdr-hpsdr-bridge.service ]; then
        echo "HPSDR bridge service file already exists, skipping."
        sudo systemctl restart ubersdr-hpsdr-bridge.service
    else
        if curl -fsSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/clients/hpsdr/ubersdr-hpsdr-bridge.service -o /tmp/ubersdr-hpsdr-bridge.service 2>/dev/null; then
            sudo mv /tmp/ubersdr-hpsdr-bridge.service /etc/systemd/system/ubersdr-hpsdr-bridge.service
            sudo systemctl daemon-reload
            sudo systemctl enable ubersdr-hpsdr-bridge.service
            sudo systemctl start ubersdr-hpsdr-bridge.service
            echo "HPSDR bridge service installed, enabled, and started."
        else
            echo "Warning: Failed to download HPSDR bridge service file. Skipping service installation."
        fi
    fi
else
    echo "Warning: Failed to download HPSDR bridge binary. Skipping HPSDR bridge installation."
fi

# Install RTL-TCP bridge binary
echo "Installing UberSDR RTL-TCP bridge..."
if curl -fsSL https://github.com/madpsy/ka9q_ubersdr/releases/download/latest/ubersdr-rtltcp-bridge_${ARCH_SUFFIX} -o /tmp/ubersdr-rtltcp-bridge 2>/dev/null; then
    sudo mv /tmp/ubersdr-rtltcp-bridge /usr/local/bin/ubersdr-rtltcp-bridge
    sudo chmod +x /usr/local/bin/ubersdr-rtltcp-bridge
    echo "RTL-TCP bridge binary installed successfully."

    # Install systemd service
    if [ -f /etc/systemd/system/ubersdr-rtltcp-bridge.service ]; then
        echo "RTL-TCP bridge service file already exists, skipping."
        sudo systemctl restart ubersdr-rtltcp-bridge.service
    else
        if curl -fsSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/clients/rtl_sdr/ubersdr-rtltcp-bridge.service -o /tmp/ubersdr-rtltcp-bridge.service 2>/dev/null; then
            sudo mv /tmp/ubersdr-rtltcp-bridge.service /etc/systemd/system/ubersdr-rtltcp-bridge.service
            sudo systemctl daemon-reload
            sudo systemctl enable ubersdr-rtltcp-bridge.service
            sudo systemctl start ubersdr-rtltcp-bridge.service
            echo "RTL-TCP bridge service installed, enabled, and started."
        else
            echo "Warning: Failed to download RTL-TCP bridge service file. Skipping service installation."
        fi
    fi
else
    echo "Warning: Failed to download RTL-TCP bridge binary. Skipping RTL-TCP bridge installation."
fi

# Remove the retired real-load daemon (cpuset-corrected load averages) from
# older installs. UberSDR reads /proc/loadavg directly, and the
# /run/real-load-avg bind mount could stop the container starting after a
# reboot if Docker created the path before the daemon did.
if [ -f /etc/systemd/system/real-load-daemon.service ] || [ -e /usr/local/bin/real-load-daemon.sh ]; then
    echo "Removing retired real-load daemon..."
    sudo systemctl disable --now real-load-daemon.service 2>/dev/null || true
    sudo rm -f /etc/systemd/system/real-load-daemon.service
    sudo systemctl daemon-reload
    sudo rm -f /usr/local/bin/real-load-daemon.sh /usr/local/bin/real-load.sh
fi
sudo rm -rf /run/real-load-avg /run/real-load-daemon.pid
if [ -f "$ACTUAL_HOME/ubersdr/docker-compose.yml" ] && \
   grep -q '^[[:space:]]*-[[:space:]]*/run/real-load-avg:' "$ACTUAL_HOME/ubersdr/docker-compose.yml"; then
    echo "Removing /run/real-load-avg mount from docker-compose.yml..."
    sudo sed -i '/^[[:space:]]*-[[:space:]]*\/run\/real-load-avg:/d' "$ACTUAL_HOME/ubersdr/docker-compose.yml"
fi

# Create ubersdr directory in user's home
echo "Creating ~/ubersdr directory..."
sudo -u "$ACTUAL_USER" mkdir -p "$ACTUAL_HOME/ubersdr"

# Fetch merge-compose.sh now that the ubersdr directory exists, so it is
# available for the compose merge step below
echo "Fetching merge-compose.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/merge-compose.sh \
    -o "$ACTUAL_HOME/ubersdr/merge-compose.sh" 2>/dev/null || true
chmod +x "$ACTUAL_HOME/ubersdr/merge-compose.sh" 2>/dev/null || true

# Generate SSH key for GoTTY container if it doesn't exist
SSH_KEY_PATH="$ACTUAL_HOME/.ssh/ubersdr_gotty_key"
if [ ! -f "$SSH_KEY_PATH" ]; then
    echo "Generating SSH key for GoTTY container..."
    sudo -u "$ACTUAL_USER" mkdir -p "$ACTUAL_HOME/.ssh"
    sudo -u "$ACTUAL_USER" chmod 700 "$ACTUAL_HOME/.ssh"

    # Generate SSH key without passphrase (fully automatic)
    sudo -u "$ACTUAL_USER" ssh-keygen -t ed25519 -f "$SSH_KEY_PATH" -N "" -C "ubersdr-gotty@$(hostname)"
    sudo -u "$ACTUAL_USER" chmod 600 "$SSH_KEY_PATH"
    sudo -u "$ACTUAL_USER" chmod 644 "$SSH_KEY_PATH.pub"

    echo "SSH key generated successfully."
else
    echo "SSH key for GoTTY already exists, skipping generation."
fi

# Add public key to authorized_keys if not already present
AUTHORIZED_KEYS="$ACTUAL_HOME/.ssh/authorized_keys"
PUBLIC_KEY=$(cat "$SSH_KEY_PATH.pub")

if [ -f "$AUTHORIZED_KEYS" ]; then
    # authorized_keys exists - check if key is already present
    # grep -F treats the pattern as a fixed string (literal match of the entire public key)
    if grep -qF "$PUBLIC_KEY" "$AUTHORIZED_KEYS"; then
        echo "GoTTY public key already in authorized_keys."
    else
        echo "Adding GoTTY public key to authorized_keys..."
        # Ensure file ends with newline, then append key with newline
        [ -n "$(tail -c1 "$AUTHORIZED_KEYS")" ] && sudo -u "$ACTUAL_USER" bash -c "echo '' >> '$AUTHORIZED_KEYS'"
        sudo -u "$ACTUAL_USER" bash -c "printf '%s\n' '$PUBLIC_KEY' >> '$AUTHORIZED_KEYS'"
        sudo -u "$ACTUAL_USER" chmod 600 "$AUTHORIZED_KEYS"
        # Verify the key was actually written
        if grep -qF "$PUBLIC_KEY" "$AUTHORIZED_KEYS"; then
            echo "Public key added successfully."
        else
            echo "Error: Failed to add GoTTY public key to authorized_keys. GoTTY SSH access will not work."
            exit 1
        fi
    fi
else
    # authorized_keys doesn't exist - create it
    echo "Creating authorized_keys and adding GoTTY public key..."
    sudo -u "$ACTUAL_USER" bash -c "printf '%s\n' '$PUBLIC_KEY' > '$AUTHORIZED_KEYS'"
    sudo -u "$ACTUAL_USER" chmod 600 "$AUTHORIZED_KEYS"
    # Verify the key was actually written
    if grep -qF "$PUBLIC_KEY" "$AUTHORIZED_KEYS"; then
        echo "authorized_keys created and public key added successfully."
    else
        echo "Error: Failed to create authorized_keys or write GoTTY public key. GoTTY SSH access will not work."
        exit 1
    fi
fi

# Check if docker-compose.yml already exists
if [ -f "$ACTUAL_HOME/ubersdr/docker-compose.yml" ] && [ $FORCE_COMPOSE -eq 0 ]; then
    echo "Existing docker-compose.yml detected. Preserving file."
    echo "Hint: Use --force-compose to overwrite docker-compose.yml."

    # Attempt to merge any new services/volumes from the upstream template
    if [ $YQ_AVAILABLE -eq 1 ] && [ -x "$ACTUAL_HOME/ubersdr/merge-compose.sh" ]; then
        bash "$ACTUAL_HOME/ubersdr/merge-compose.sh" "$ACTUAL_HOME/ubersdr/docker-compose.yml" --exclude=caddy || \
            echo "Warning: merge-compose.sh encountered an error. docker-compose.yml unchanged."
    else
        echo "Skipping new container check (yq unavailable or merge-compose.sh not found)."
    fi
else
    # Capture existing port configuration before overwriting
    if [ -f "$ACTUAL_HOME/ubersdr/docker-compose.yml" ]; then
        read OLD_UBERSDR_PORT OLD_KIWI_PORT < <(extract_ubersdr_ports "$ACTUAL_HOME/ubersdr/docker-compose.yml")

        if [ $FORCE_COMPOSE -eq 1 ]; then
            echo "Forcing docker-compose.yml overwrite (--force-compose)..."
            if [ "$OLD_UBERSDR_PORT" != "8080" ] || [ "$OLD_KIWI_PORT" != "8073" ]; then
                echo "Detected custom port mappings - will preserve them:"
                echo "  UberSDR port: $OLD_UBERSDR_PORT"
                echo "  KiwiSDR port: $OLD_KIWI_PORT"
            else
                echo "No custom port mappings detected (using defaults: 8080, 8073)"
            fi
        else
            echo "Fetching docker-compose configuration..."
        fi
    else
        # No existing file - use defaults
        OLD_UBERSDR_PORT=8080
        OLD_KIWI_PORT=8073
        echo "Fetching docker-compose configuration..."
    fi

    # Download new docker-compose.yml
    curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/docker/docker-compose-dockerhub.yml -o "$ACTUAL_HOME/ubersdr/docker-compose.yml"

    # Restore custom ports if they existed
    if [ "$OLD_UBERSDR_PORT" != "8080" ] || [ "$OLD_KIWI_PORT" != "8073" ]; then
        echo "Restoring custom port mappings..."
        restore_ubersdr_ports "$ACTUAL_HOME/ubersdr/docker-compose.yml" "$OLD_UBERSDR_PORT" "$OLD_KIWI_PORT"
    fi
fi

echo "Fetching caddy-entrypoint.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/docker/caddy-entrypoint.sh -o "$ACTUAL_HOME/ubersdr/caddy-entrypoint.sh"
chmod +x "$ACTUAL_HOME/ubersdr/caddy-entrypoint.sh"

echo "Fetching generate_wisdom.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/generate_wisdom.sh -o "$ACTUAL_HOME/ubersdr/generate_wisdom.sh"
chmod +x "$ACTUAL_HOME/ubersdr/generate_wisdom.sh"

echo "Fetching get-password.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/get-password.sh -o "$ACTUAL_HOME/ubersdr/get-password.sh"
chmod +x "$ACTUAL_HOME/ubersdr/get-password.sh"

echo "Fetching get-uuid.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/get-uuid.sh -o "$ACTUAL_HOME/ubersdr/get-uuid.sh"
chmod +x "$ACTUAL_HOME/ubersdr/get-uuid.sh"

# Needed by generate_wisdom.sh, which asks it which FFT the front end sample rate makes
# radiod plan. Without it the wisdom run falls back to assuming 64.8 MSPS and would
# generate for a transform a 129.6 MSPS receiver never uses.
echo "Fetching get-samprate.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/get-samprate.sh -o "$ACTUAL_HOME/ubersdr/get-samprate.sh"
chmod +x "$ACTUAL_HOME/ubersdr/get-samprate.sh"

echo "Fetching set-password.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/set-password.sh -o "$ACTUAL_HOME/ubersdr/set-password.sh"
chmod +x "$ACTUAL_HOME/ubersdr/set-password.sh"

echo "Fetching widget-ai.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/widget-ai.sh -o "$ACTUAL_HOME/ubersdr/widget-ai.sh"
chmod +x "$ACTUAL_HOME/ubersdr/widget-ai.sh"

echo "Fetching restart-ubersdr.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/restart-ubersdr.sh -o "$ACTUAL_HOME/ubersdr/restart-ubersdr.sh"
chmod +x "$ACTUAL_HOME/ubersdr/restart-ubersdr.sh"

echo "Fetching stop-ubersdr.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/stop-ubersdr.sh -o "$ACTUAL_HOME/ubersdr/stop-ubersdr.sh"
chmod +x "$ACTUAL_HOME/ubersdr/stop-ubersdr.sh"

echo "Fetching start-ubersdr.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/start-ubersdr.sh -o "$ACTUAL_HOME/ubersdr/start-ubersdr.sh"
chmod +x "$ACTUAL_HOME/ubersdr/start-ubersdr.sh"

echo "Fetching repair-database.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/repair-database.sh -o "$ACTUAL_HOME/ubersdr/repair-database.sh"
chmod +x "$ACTUAL_HOME/ubersdr/repair-database.sh"

echo "Fetching check-health.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/check-health.sh -o "$ACTUAL_HOME/ubersdr/check-health.sh"
chmod +x "$ACTUAL_HOME/ubersdr/check-health.sh"

echo "Fetching update-ubersdr.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/update-ubersdr.sh -o "$ACTUAL_HOME/ubersdr/update-ubersdr.sh"
chmod +x "$ACTUAL_HOME/ubersdr/update-ubersdr.sh"

echo "Fetching rotctld.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/rotctld.sh -o "$ACTUAL_HOME/ubersdr/rotctld.sh"
chmod +x "$ACTUAL_HOME/ubersdr/rotctld.sh"

echo "Fetching cpu_governor.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/cpu_governor.sh -o "$ACTUAL_HOME/ubersdr/cpu_governor.sh"
chmod +x "$ACTUAL_HOME/ubersdr/cpu_governor.sh"

echo "Fetching suggest-radiod-cpuset.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/suggest-radiod-cpuset.sh -o "$ACTUAL_HOME/ubersdr/suggest-radiod-cpuset.sh"
chmod +x "$ACTUAL_HOME/ubersdr/suggest-radiod-cpuset.sh"

echo "Fetching radiod-cpu-info.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/radiod-cpu-info.sh -o "$ACTUAL_HOME/ubersdr/radiod-cpu-info.sh"
chmod +x "$ACTUAL_HOME/ubersdr/radiod-cpu-info.sh"

echo "Fetching get-cpu.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/get-cpu.sh -o "$ACTUAL_HOME/ubersdr/get-cpu.sh"
chmod +x "$ACTUAL_HOME/ubersdr/get-cpu.sh"

echo "Fetching check_time.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/check_time.sh -o "$ACTUAL_HOME/ubersdr/check_time.sh"
chmod +x "$ACTUAL_HOME/ubersdr/check_time.sh"

echo "Fetching install_cwskimmer.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ubersdr-cwskimmer/refs/heads/main/install-hub.sh -o "$ACTUAL_HOME/ubersdr/install_cwskimmer.sh"
chmod +x "$ACTUAL_HOME/ubersdr/install_cwskimmer.sh"

echo "Fetching manage_addons.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/manage_addons.sh -o "$ACTUAL_HOME/ubersdr/manage_addons.sh"
chmod +x "$ACTUAL_HOME/ubersdr/manage_addons.sh"

echo "Fetching start-support.sh script..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/start-support.sh -o "$ACTUAL_HOME/ubersdr/start-support.sh"
chmod +x "$ACTUAL_HOME/ubersdr/start-support.sh"

echo "Fetching addons.json..."
curl -sSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/refs/heads/main/addons.json -o "$ACTUAL_HOME/ubersdr/addons.json"

echo "Fetching benchmark binary..."
if curl -fsSL https://github.com/madpsy/ka9q_ubersdr/releases/download/latest/benchmark_${ARCH_SUFFIX} -o "$ACTUAL_HOME/ubersdr/benchmark" 2>/dev/null; then
    chmod +x "$ACTUAL_HOME/ubersdr/benchmark"
    echo "benchmark binary installed to ~/ubersdr/benchmark."
else
    echo "Warning: Failed to download benchmark binary. Skipping."
fi

# hl2tool, for a Hermes-Lite 2 front end: flashes its gateware (hl2tool flash --latest
# fetches the kiwi-offload image radiod's hl2 driver needs) and sets its MAC and fixed IP.
# From hermeslite2's releases, like the other binaries here from this repository's.
# Downloaded to a temporary file first, so a failed download never replaces a working
# copy with a partial one.
echo "Fetching hl2tool (Hermes-Lite 2 gateware and network tool)..."
if curl -fsSL https://github.com/madpsy/hermeslite2/releases/download/latest/hl2tool_${ARCH_SUFFIX} -o /tmp/hl2tool.download 2>/dev/null \
   && chmod +x /tmp/hl2tool.download && /tmp/hl2tool.download --version >/dev/null 2>&1; then
    mv -f /tmp/hl2tool.download "$ACTUAL_HOME/ubersdr/hl2tool"
    echo "hl2tool installed to ~/ubersdr/hl2tool ($("$ACTUAL_HOME/ubersdr/hl2tool" --version))."
else
    rm -f /tmp/hl2tool.download
    echo "Warning: Failed to download hl2tool. Skipping."
fi

# Attempt to upload any existing FFTW wisdom to the community catalog before
# restarting containers. Non-interactive, non-fatal — errors are fully ignored.
if [ -x "$ACTUAL_HOME/ubersdr/generate_wisdom.sh" ]; then
    bash "$ACTUAL_HOME/ubersdr/generate_wisdom.sh" --upload-only 2>/dev/null || true
fi

# Migrate FFTW Wisdom file if it exists in the wrong location (before starting containers)
#OLD_WISDOM_FILE="/var/lib/docker/volumes/ubersdr_radiod-config/_data/wisdom"
#WISDOM_FILE="/var/lib/docker/volumes/ubersdr_radiod-data/_data/wisdom"

#if sudo test -f "$OLD_WISDOM_FILE" && ! sudo test -f "$WISDOM_FILE"; then
#    echo
#    echo "Found FFTW Wisdom file in old location, migrating to correct location..."
#    sudo mv "$OLD_WISDOM_FILE" "$WISDOM_FILE"
#    echo "FFTW Wisdom file migrated successfully."
#fi

# A radio on its own network port (--hl2=INTERFACE, --web888=INTERFACE). Sets up, once,
# everything that differs from an RX888 install, all of which later updates (run without
# the option) keep:
#   - the port gets a fixed link-local address, 169.254.1.1/16, and no DHCP;
#   - its interrupt and NAPI thread go to the last CPU core, at real-time priority
#     (ubersdr-<radio>-nic.service), so the ~80,000 packets a second are never left in
#     the ring;
#   - the Docker macvlan network <radio>-net on the port, where radiod gets 169.254.1.2;
#   - the radio is found and checked: setup_hl2, setup_web888;
#   - docker-compose.override.yml puts radiod on that network and tells its container
#     which template to seed the radiod config from (RADIOD_FRONTEND and the address).
# Either radio gives itself a 169.254.x.y address when no DHCP server answers, so the
# link needs no DHCP server, and should not have one.
RADIO_HOST_ADDR=169.254.1.1
RADIO_RADIOD_ADDR=169.254.1.2
HL2_FIXED_ADDR=169.254.2.2     # for an HL2 whose own address would clash with those two
WEB888_LINK_ADDR=169.254.88.88 # what a Web-888's SD card image gives itself without DHCP
WEB888_IMAGE_URL=https://github.com/madpsy/kiwi-offload/releases/tag/web888-card

# The port, its interrupt and radiod's network on it. $1: about how many packets a second.
setup_radio_port() {
    local ifc=$RADIO_IF pps=$1 unit=ubersdr-$RADIO_KEY net=$RADIO_KEY-net other=hl2
    [ "$RADIO_KEY" = hl2 ] && other=web888

    # One radio at a time: both would use the same addresses, and Docker refuses a second
    # network with the same subnet.
    if sudo docker network inspect "$other-net" >/dev/null 2>&1; then
        echo "Error: this machine is set up for the other network radio (install-hub.sh --$other)."
        echo "To use a $RADIO_NAME instead, undo that first:"
        echo "  cd ~/ubersdr && docker compose stop ka9q-radio && docker compose rm -f ka9q-radio"
        echo "  docker network rm $other-net"
        echo "  sudo systemctl disable --now ubersdr-$other-nic"
        echo "  sudo nmcli connection delete ubersdr-$other    # with NetworkManager, or else:"
        echo "  sudo rm /etc/systemd/network/05-ubersdr-$other.network"
        echo "and take the $other lines out of ~/ubersdr/docker-compose.override.yml (or remove"
        echo "the file if there is nothing else in it). Then re-run this script."
        exit 1
    fi

    # radiod's default route (and so its multicast to UberSDR) must stay on sdr-network,
    # which the override pins with gw_priority: Docker Engine 28 and Compose 2.33.1 or
    # later. An older Docker either rejects the key or ignores it, and then radiod's
    # multicast may leave by the radio's port and UberSDR hears nothing.
    local dv cv
    dv=$(sudo docker version --format '{{.Server.Version}}' 2>/dev/null)
    cv=$(sudo docker compose version --short 2>/dev/null); cv=${cv#v}
    if [ "$(printf '%s\n' 28.0.0 "$dv" | sort -V | head -1)" != 28.0.0 ] || \
       [ "$(printf '%s\n' 2.33.1 "$cv" | sort -V | head -1)" != 2.33.1 ]; then
        echo "Error: a $RADIO_NAME needs Docker Engine 28 or later and Docker Compose 2.33.1"
        echo "or later; this machine has Engine ${dv:-?} and Compose ${cv:-?}. Upgrade Docker"
        echo "(https://docs.docker.com/engine/install/), then re-run this script."
        exit 1
    fi

    # The port's address. NetworkManager when it manages the port, else systemd-networkd.
    if systemctl is-active --quiet NetworkManager && command -v nmcli >/dev/null && \
       ! nmcli -t -f DEVICE,STATE device 2>/dev/null | grep -q "^$ifc:unmanaged"; then
        if ! nmcli -t -f NAME connection show | grep -qx $unit; then
            sudo nmcli connection add type ethernet ifname "$ifc" con-name $unit \
                ipv4.method manual ipv4.addresses "$RADIO_HOST_ADDR/16" ipv4.never-default yes \
                ipv6.method disabled connection.autoconnect yes connection.autoconnect-priority 100 >/dev/null
        fi
        sudo nmcli connection up $unit >/dev/null || { echo "Error: NetworkManager could not bring up $ifc."; exit 1; }
        echo "$ifc: $RADIO_HOST_ADDR/16 (NetworkManager connection $unit)"
    elif systemctl is-active --quiet systemd-networkd; then
        # Sorts before netplan's 10-netplan-* files, so it wins over a catch-all DHCP match.
        sudo mkdir -p /etc/systemd/network
        sudo tee "/etc/systemd/network/05-$unit.network" >/dev/null <<EOF
# The $RADIO_NAME's port (install-hub.sh --$RADIO_KEY): no DHCP, a fixed link-local address.
# radiod reaches the radio over the Docker macvlan network $net ($RADIO_RADIOD_ADDR);
# this address is the host's own, for reaching the radio's own tools and pages.
[Match]
Name=$ifc

[Link]
RequiredForOnline=no

[Network]
Address=$RADIO_HOST_ADDR/16
DHCP=no
LinkLocalAddressing=no
IPv6AcceptRA=no
LLMNR=no
MulticastDNS=no
EOF
        sudo networkctl reload
        sudo networkctl reconfigure "$ifc" 2>/dev/null || true
        echo "$ifc: $RADIO_HOST_ADDR/16 (/etc/systemd/network/05-$unit.network)"
    else
        echo "Error: neither NetworkManager nor systemd-networkd manages $ifc, so its address"
        echo "can't be set up. Give it $RADIO_HOST_ADDR/16 with no DHCP, then re-run this script."
        exit 1
    fi
    for _ in $(seq 1 20); do
        ip -4 -o addr show dev "$ifc" | grep -q " $RADIO_HOST_ADDR/" && break
        sleep 1
    done

    # Interrupt and NAPI thread on the last core, real-time.
    local core=$(( $(nproc --all) - 1 ))
    sudo tee /usr/local/sbin/$unit-nic >/dev/null <<EOF
#!/bin/sh
# Installed by install-hub.sh --$RADIO_KEY. The radio's port receives ~$pps packets a second,
# and a small NIC receive ring holds only a few milliseconds of them. Keep its interrupt
# on core $core, and drain the ring in its own kernel thread (threaded NAPI) at real-time
# priority on that core, so nothing else there can delay it long enough to lose packets.
# Keep radiod's cpuset (docker-compose.yml) off core $core.
DEV=$ifc
CORE=$core
for irq in \$(awk -F: "/\$DEV/ {gsub(/ /,\"\",\\\$1); print \\\$1}" /proc/interrupts); do
    echo \$CORE > /proc/irq/\$irq/smp_affinity_list
done
echo 1 > /sys/class/net/\$DEV/threaded 2>/dev/null || true
sleep 1
for pid in \$(pgrep "^napi/\$DEV"); do
    taskset -p -c \$CORE "\$pid" >/dev/null
    chrt -f -p 50 "\$pid"
done
EOF
    sudo chmod 755 /usr/local/sbin/$unit-nic
    sudo tee /etc/systemd/system/$unit-nic.service >/dev/null <<EOF
[Unit]
Description=$RADIO_NAME port $ifc: interrupt and NAPI thread on core $core, real-time
After=sys-subsystem-net-devices-$ifc.device network.target
BindsTo=sys-subsystem-net-devices-$ifc.device

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/$unit-nic

[Install]
WantedBy=multi-user.target
EOF
    sudo systemctl daemon-reload
    sudo systemctl enable $unit-nic.service >/dev/null 2>&1
    sudo systemctl restart $unit-nic.service || echo "Warning: $unit-nic.service failed; see: systemctl status $unit-nic"
    echo "$ifc: interrupt and NAPI thread on core $core ($unit-nic.service)"
    if grep -A12 '^  ka9q-radio:' "$ACTUAL_HOME/ubersdr/docker-compose.yml" 2>/dev/null | \
       grep -E '^\s+cpuset:' | grep -Eq "[\"', ]$core([\"', -]|$)"; then
        echo "Warning: radiod's cpuset in docker-compose.yml includes core $core, where $ifc's"
        echo "interrupt is handled. Move radiod off it, or packets will be lost when it is busy."
    fi

    # The macvlan network radiod uses to reach the radio. It is tied to the port's name:
    # if the port was renamed (a USB adapter in another socket), recreate it on the new
    # one, provided nothing but radiod uses it (radiod is recreated on it further on).
    if sudo docker network inspect $net >/dev/null 2>&1; then
        local parent users
        parent=$(sudo docker network inspect $net --format '{{index .Options "parent"}}')
        if [ "$parent" != "$ifc" ]; then
            users=$(sudo docker network inspect $net --format '{{range .Containers}}{{.Name}} {{end}}')
            if [ -n "$(echo $users | tr ' ' '\n' | grep -vx ka9q-radio)" ]; then
                echo "Error: the Docker network $net is on $parent, not $ifc, and is used by: $users"
                echo "Disconnect those containers from it, then re-run this script."
                exit 1
            fi
            echo "The Docker network $net was on $parent: recreating it on $ifc."
            for c in $users; do sudo docker network disconnect -f $net "$c"; done
            sudo docker network rm $net >/dev/null
        fi
    fi
    if ! sudo docker network inspect $net >/dev/null 2>&1; then
        sudo docker network create -d macvlan --subnet 169.254.0.0/16 --ip-range 169.254.1.0/24 \
            --gateway "$RADIO_HOST_ADDR" -o parent="$ifc" $net >/dev/null
    fi
    echo "Docker network $net on $ifc (radiod at $RADIO_RADIOD_ADDR)"
}

# The override, which docker compose and this script load with docker-compose.yml.
# $1: the radio's address; $2: 1 if the radio answered there just now, 0 if it is only
# the address already in the override.
write_radio_override() {
    local addr=$1 found=$2 net=$RADIO_KEY-net var=${RADIO_KEY^^}_ADDRESS
    local ov="$ACTUAL_HOME/ubersdr/docker-compose.override.yml"
    local snippet
    snippet=$(cat <<EOF
# $RADIO_NAME on $RADIO_IF (install-hub.sh --$RADIO_KEY): radiod reaches the radio over the
# macvlan network $net. RADIOD_FRONTEND and $var only choose the radiod
# config when its volume is first created; edit the config itself after that.
services:
  ka9q-radio:
    environment:
      RADIOD_FRONTEND: $RADIO_KEY
      $var: "$addr"
    networks:
      sdr-network:
        gw_priority: 100
      $net:
        ipv4_address: $RADIO_RADIOD_ADDR
networks:
  $net:
    external: true
EOF
)
    if [ ! -f "$ov" ]; then
        echo "$snippet" > "$ov"
        echo "Wrote docker-compose.override.yml"
    elif grep -q "$net" "$ov"; then
        if [ "$found" = 1 ] && ! grep -q "$var: \"$addr\"" "$ov"; then
            sed -i "s|^\( *$var:\).*|\1 \"$addr\"|" "$ov"
            echo "docker-compose.override.yml: $var is now $addr"
        else
            echo "docker-compose.override.yml already sets up the $RADIO_NAME"
        fi
    elif [ "$YQ_AVAILABLE" -eq 1 ]; then
        echo "$snippet" > /tmp/ubersdr-radio-override.yml
        cp "$ov" "$ov.pre-$RADIO_KEY"
        yq eval-all '. as $i ireduce ({}; . * $i)' "$ov.pre-$RADIO_KEY" /tmp/ubersdr-radio-override.yml > "$ov"
        rm -f /tmp/ubersdr-radio-override.yml
        echo "Added the $RADIO_NAME to docker-compose.override.yml (previous copy: docker-compose.override.yml.pre-$RADIO_KEY)"
    else
        echo "Error: docker-compose.override.yml exists and yq is not available to add to it. Add:"
        echo "$snippet"
        exit 1
    fi

    # The radiod config is chosen once, when its volume is created. Say so if this
    # install already has one for another front end.
    local conf=/var/lib/docker/volumes/ubersdr_radiod-config/_data/radiod@ubersdr.conf
    if sudo test -f "$conf" && ! sudo grep -Eq "^\s*hardware\s*=\s*$RADIO_KEY" "$conf"; then
        echo
        echo "Note: this install's radiod config is not for a $RADIO_NAME, and is kept as it is."
        echo "Set it up for one (hardware = $RADIO_KEY and a [$RADIO_KEY] section; the template is"
        echo "radiod@ubersdr-$RADIO_KEY.conf in the ka9q-radio image), or remove the radiod-config"
        echo "volume to have it created for the $RADIO_NAME."
    fi
    echo
}

# The address already in the override, if any.
radio_override_addr() {
    local ov="$ACTUAL_HOME/ubersdr/docker-compose.override.yml"
    [ -f "$ov" ] || return 0
    sed -n "s/^ *${RADIO_KEY^^}_ADDRESS: *\"\{0,1\}\([A-Za-z0-9.-]*\)\"\{0,1\}.*/\1/p" "$ov" | head -1
}

# Hermes-Lite 2: found by broadcast and its gateware checked (the kiwi-offload gateware,
# which hl2tool flash --latest installs).
setup_hl2() {
    local ifc=$RADIO_IF
    echo
    echo "=== Hermes-Lite 2 on $ifc ==="
    setup_radio_port 85,700

    # The radio: found by broadcast, unless radiod is already streaming from it (then it
    # doesn't answer, and the address in the override stands).
    local addr="" info="" gw="" rcv="" minor=0 hl2tool="$ACTUAL_HOME/ubersdr/hl2tool"
    hl2_find() {        # sets info, addr, gw, rcv, minor; info stays empty if nothing answered
        local out
        info=""
        [ -x "$hl2tool" ] || return 0
        for _ in $(seq 1 10); do
            if out=$("$hl2tool" discover 169.254.255.255 2>/dev/null); then info=$out; break; fi
            sleep 3
        done
        [ -n "$info" ] || return 0
        addr=$(echo "$info" | awk '/IP address/ {print $4; exit}')
        gw=$(echo "$info" | awk '/Gateware/ {print $3; exit}')
        rcv=$(echo "$info" | awk '/Receivers/ {print $3; exit}')
        minor=${gw#*.}
        case "$minor" in ''|*[!0-9]*) minor=0 ;; esac
    }
    addr=$(radio_override_addr)
    hl2_find
    if [ -n "$info" ]; then
        echo "Found the Hermes-Lite 2:"
        echo "$info" | sed -n '/IP address/,/State/p'
        # The kiwi-offload gateware reports 15 receivers and a minor version of 200 or more.
        if [ "$rcv" != 15 ] || [ "$minor" -lt 200 ]; then
            # Flash it: --hl2 asks for an HL2 set up for UberSDR. hl2tool downloads the
            # kiwi-offload image from hermeslite2's newest release, checks it against the
            # release's SHA256SUMS and the board, programs the update area (the factory
            # image is never touched) and waits for the radio to restart on it.
            echo
            echo "It runs gateware $gw, not the kiwi-offload gateware UberSDR's HL2 driver needs."
            echo "Flashing the kiwi-offload gateware from the newest hermeslite2 release..."
            if ! "$hl2tool" -i "$addr" --yes flash --latest; then
                echo "Error: flashing failed (see above). Power-cycle the radio, then re-run this script."
                exit 1
            fi
            hl2_find
            if [ -z "$info" ] || [ "$rcv" != 15 ] || [ "$minor" -lt 200 ]; then
                echo "Error: after flashing the radio ${info:+at $addr }reports gateware ${gw:-?} with ${rcv:-?} receivers."
                echo "Power-cycle it and re-run this script."
                exit 1
            fi
            echo "The Hermes-Lite 2 at $addr now runs the kiwi-offload gateware $gw."
        fi
        # Without DHCP the radio gives itself 169.254.(MAC byte 5).(MAC byte 6), which for
        # a MAC ending 01:01 or 01:02 is the host's or radiod's address here. Give such a
        # radio a fixed address instead (stored in its EEPROM).
        if [ "$addr" = "$RADIO_HOST_ADDR" ] || [ "$addr" = "$RADIO_RADIOD_ADDR" ]; then
            echo
            echo "The radio's address $addr is the one this link uses for the host or radiod:"
            echo "giving the radio the fixed address $HL2_FIXED_ADDR."
            if ! "$hl2tool" -i "$addr" --yes --reboot ip set "$HL2_FIXED_ADDR"; then
                echo "Error: setting the radio's address failed (see above). Re-run this script."
                exit 1
            fi
            hl2_find
            if [ "$addr" != "$HL2_FIXED_ADDR" ]; then
                echo "Error: the radio answers at ${addr:-nothing}, not $HL2_FIXED_ADDR. Power-cycle it and re-run this script."
                exit 1
            fi
        fi
    elif [ -n "$addr" ]; then
        echo "The Hermes-Lite 2 didn't answer (radiod streaming from it?): keeping $addr."
    else
        echo "Error: no Hermes-Lite 2 answered on $ifc. Check it is powered and connected"
        echo "to $ifc, wait a minute for it to give itself an address, and re-run this script."
        exit 1
    fi

    write_radio_override "$addr" "$([ -n "$info" ] && echo 1 || echo 0)"
}

# What kiwi-offload says of itself at address $1: one line of JSON, or nothing.
web888_probe() {
    timeout 5 bash -c 'exec 3<>"/dev/tcp/$1/9073" && printf "KIWI-OFFLOAD-INF\n" >&3 && head -c 8192 <&3' _ "$1" 2>/dev/null | tr -d '\0' || true
}

# Web-888: found at the address its SD card image gives itself without DHCP, and asked
# what it runs. There is nothing to flash from here: its software is its SD card.
setup_web888() {
    local ifc=$RADIO_IF
    echo
    echo "=== Web-888 on $ifc ==="
    setup_radio_port 79,400

    # It first asks for DHCP, and takes its own address after about a minute without an
    # answer. One with a card from before that (30 December 2026) has another 169.254
    # address, which only its name finds.
    local addr="" info="" old="" name="" t0=$SECONDS
    old=$(radio_override_addr)
    echo "Looking for the Web-888 (up to 2 minutes: it waits for a DHCP server first)..."
    while (( SECONDS - t0 < 130 )); do
        name=$(getent ahostsv4 web-888.local 2>/dev/null | awk '$1 ~ /^169\.254\./ {print $1; exit}') || true
        for addr in $(printf '%s\n' $old "$WEB888_LINK_ADDR" $name | awk '!seen[$0]++'); do
            info=$(web888_probe "$addr")
            case "$info" in *'"board":"web888"'*) break 2 ;; esac
            info=""
        done
        # Something that answers pings there but not this runs other software.
        (( SECONDS - t0 > 90 )) && ping -c 1 -W 1 "$WEB888_LINK_ADDR" >/dev/null 2>&1 && break
        sleep 3
    done
    if [ -z "$info" ]; then
        if [ -n "$old" ]; then
            echo "The Web-888 didn't answer: keeping its address, $old."
            write_radio_override "$old" 0
            return 0
        fi
        echo "Error: no Web-888 running kiwi-offload answered on $ifc. Check that it is powered,"
        echo "connected straight to $ifc, and started from the kiwi-offload SD card image: the"
        echo "software it is sold with can't be used. The image, and how to write it to a card:"
        echo "  $WEB888_IMAGE_URL"
        echo "Then re-run this script."
        exit 1
    fi
    echo "Found the Web-888 at $addr (kiwi-offload $(sed -n 's/.*"kbridge":"\([^"]*\)".*/\1/p' <<<"$info"))."
    case "$info" in
        *'"whole_band":"no"'*)
            echo "Error: it is in slices mode, which has no whole-band stream for UberSDR. Switch it to"
            echo "the whole band on its admin page (see below), then re-run this script."
            web888_page "$addr"
            exit 1
            ;;
        *'"whole_band":'*) ;;
        *)
            echo "Error: its SD card is too old for UberSDR. Write the current image to it:"
            echo "  $WEB888_IMAGE_URL"
            exit 1
            ;;
    esac
    web888_page "$addr"
    write_radio_override "$addr" 1
}

# The Web-888's own page is only reachable from this machine now: say how to open it.
web888_page() {
    echo "Its own page (attenuator, GPS, mode): from another computer, run"
    echo "  ssh -L 8888:$1:8073 $ACTUAL_USER@$ACTUAL_HOSTNAME"
    echo "and open http://localhost:8888/ (its admin page: http://localhost:8888/admin.html)."
}

case "$RADIO_KEY" in
    hl2) setup_hl2 ;;
    web888) setup_web888 ;;
esac

# radiod sends every channel's audio and status as multicast on the bridge of the
# Compose network sdr-network. A Linux bridge forwards multicast only to the ports
# that joined a group, but it learns that from their IGMP reports, and those stop
# once nothing on the bridge sends IGMP queries: Docker's bridges have no querier.
# The memberships age out after a few minutes and from then on every packet is
# flooded to every container on the network. With a dozen add-ons that is a dozen
# copies of each of radiod's packets, made inside radiod's sendto(); measured on an
# HL2 receiver with 100 listeners, about a fifth of a core. With the querier on,
# only UberSDR and radiod receive radiod's traffic.
#
# The setting belongs to the bridge, and the bridge is replaced every time the
# network is recreated, as "docker compose down" followed by "up" does on every
# update. So it is not set once: a udev rule starts ubersdr-mcast-querier for each
# Docker bridge as it appears, at boot as well, and that turns the querier on if
# the bridge is sdr-network's. Bridges of other Docker networks are left alone.
setup_mcast_querier() {
    echo "Setting up the IGMP querier for UberSDR's Docker network..."
    sudo tee /usr/local/sbin/ubersdr-mcast-querier >/dev/null <<'EOF'
#!/bin/sh
# Installed by install-hub.sh: turns on the IGMP querier of UberSDR's Docker bridge,
# so that radiod's multicast reaches only the containers that joined its groups
# instead of being flooded to every container on the network.
#
# Usage: ubersdr-mcast-querier [BRIDGE]
#   BRIDGE  a bridge that has just appeared, as the udev rule passes it: waits up to
#           a minute for Docker to finish setting up its network. Without it, every
#           Docker bridge is checked once, without waiting.
NETWORK_LABEL=sdr-network

# querier_on BRIDGE TRIES
querier_on() {
    br=$1
    tries=$2
    id=${br#br-}
    # A Docker bridge is named br- and the first 12 characters of its network's id.
    [ "$id" != "$br" ] && [ -n "$id" ] || return 0
    net=""
    i=0
    while :; do
        # Docker creates the bridge before the network is fully set up: wait for the
        # network to be known and the bridge to have its address, which the querier
        # sends its queries from.
        if net=$(docker network inspect -f '{{index .Labels "com.docker.compose.network"}}' "$id" 2>/dev/null) &&
           ip -4 -o addr show dev "$br" 2>/dev/null | grep -q inet; then
            break
        fi
        i=$((i + 1))
        [ $i -lt "$tries" ] && [ -e "/sys/class/net/$br" ] || return 0
        sleep 1
    done
    [ "$net" = "$NETWORK_LABEL" ] || return 0
    if ip link set dev "$br" type bridge mcast_snooping 1 mcast_querier 1; then
        echo "$br: IGMP querier on (Docker network $NETWORK_LABEL)"
    else
        echo "$br: could not turn on the IGMP querier" >&2
        return 1
    fi
}

if [ -n "$1" ]; then
    querier_on "$1" 60
    exit
fi
rc=0
for path in /sys/class/net/br-*; do
    [ -e "$path" ] || continue
    querier_on "${path##*/}" 1 || rc=1
done
exit $rc
EOF
    sudo chmod 755 /usr/local/sbin/ubersdr-mcast-querier

    if [ -d /run/systemd/system ] && command -v udevadm >/dev/null 2>&1; then
        # No RemainAfterExit: a bridge that disappears and comes back under the same
        # name (the Docker daemon restarting) must start the service again.
        sudo tee /etc/systemd/system/ubersdr-mcast-querier@.service >/dev/null <<'EOF'
[Unit]
Description=IGMP querier on Docker bridge %i, if it is UberSDR's sdr-network
After=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/ubersdr-mcast-querier %i
EOF
        sudo tee /etc/udev/rules.d/90-ubersdr-mcast-querier.rules >/dev/null <<'EOF'
# Installed by install-hub.sh: when a Docker bridge appears, turn on its IGMP querier
# if it belongs to UberSDR's network (see /usr/local/sbin/ubersdr-mcast-querier).
ACTION=="add", SUBSYSTEM=="net", KERNEL=="br-*", TAG+="systemd", ENV{SYSTEMD_WANTS}+="ubersdr-mcast-querier@%k.service"
EOF
        sudo systemctl daemon-reload
        sudo udevadm control --reload
    else
        echo "Warning: this host does not run systemd and udev, so the IGMP querier is set"
        echo "only when this script runs, and is lost when the Docker network is recreated."
    fi
}
# Never fatal: "set -e" does not apply inside a function called before "||", so a
# failure anywhere in it ends in this warning and the update carries on.
setup_mcast_querier || echo "Warning: could not set up the IGMP querier for UberSDR's Docker network."

# The compose files every command below uses: docker-compose.yml, plus a local
# docker-compose.override.yml when there is one. That is what a plain "docker compose"
# loads, and what start-ubersdr.sh and restart-ubersdr.sh use; naming only the first
# file would silently drop the override on every update. The override holds local
# changes that must survive this script replacing or merging docker-compose.yml, such
# as a Hermes-Lite 2's or a Web-888's network link to radiod. merge-compose.sh never touches it.
COMPOSE_FILES=(-f docker-compose.yml)
if [ -f "$ACTUAL_HOME/ubersdr/docker-compose.override.yml" ]; then
    COMPOSE_FILES+=(-f docker-compose.override.yml)
    echo "Using docker-compose.override.yml as well as docker-compose.yml."
fi

if [ -f "$INSTALLED_MARKER" ]; then
    # Re-installation - don't set new password
    echo
    echo "Existing installation detected. Preserving current admin password."

    # Pull latest images first (while old containers still run)
    echo
    echo "Pulling latest Docker images..."
    cd "$ACTUAL_HOME/ubersdr"

    if sudo -E USER="$ACTUAL_USER" GOTTY_USER="$ACTUAL_USER" HOME="$ACTUAL_HOME" HOSTNAME="$ACTUAL_HOSTNAME" docker compose "${COMPOSE_FILES[@]}" pull; then
        # Pull succeeded - proceed with restart
        echo "Pull successful. Restarting containers with new images..."

        # Clean up any existing containers and network (allow failures)
        # Use set +e so that down/up failures do not kill the script
        set +e
        echo "Stopping existing containers..."
        DOWN_SUCCESS=0
        for attempt in 1 2 3; do
            echo "Stop attempt $attempt of 3..."
            sudo -E USER="$ACTUAL_USER" GOTTY_USER="$ACTUAL_USER" HOME="$ACTUAL_HOME" HOSTNAME="$ACTUAL_HOSTNAME" docker compose "${COMPOSE_FILES[@]}" down
            DOWN_EXIT=$?
            if [ $DOWN_EXIT -eq 0 ]; then
                DOWN_SUCCESS=1
                echo "Containers stopped successfully on attempt $attempt."
                break
            else
                echo "Warning: docker compose down failed (exit $DOWN_EXIT) on attempt $attempt."
                if [ $attempt -lt 3 ]; then
                    echo "Retrying in 5 seconds..."
                    sleep 5
                fi
            fi
        done
        if [ $DOWN_SUCCESS -eq 0 ]; then
            echo "Warning: docker compose down failed after 3 attempts. Proceeding with up anyway..."
        fi
        clear_update_trigger

        echo "Pruning dangling Docker images..."
        sudo docker image prune -f || true

        # Start Docker containers without setting password, retry up to 3 times
        echo "Starting UberSDR containers..."
        UP_SUCCESS=0
        for attempt in 1 2 3; do
            echo "Start attempt $attempt of 3..."
            sudo -E USER="$ACTUAL_USER" GOTTY_USER="$ACTUAL_USER" HOME="$ACTUAL_HOME" HOSTNAME="$ACTUAL_HOSTNAME" docker compose "${COMPOSE_FILES[@]}" up -d
            UP_EXIT=$?
            if [ $UP_EXIT -eq 0 ]; then
                UP_SUCCESS=1
                echo "Containers started successfully on attempt $attempt."
                break
            else
                echo "Warning: docker compose up -d failed (exit $UP_EXIT) on attempt $attempt."
                if [ $attempt -lt 3 ]; then
                    echo "Retrying in 10 seconds..."
                    sleep 10
                fi
            fi
        done
        set -e

        if [ $UP_SUCCESS -eq 0 ]; then
            echo "ERROR: docker compose up -d failed after 3 attempts. Manual intervention required."
            echo "Run: cd ~/ubersdr && docker compose up -d"
        fi
    else
        # Pull failed - keep existing containers running
        echo "Warning: Failed to pull new images. Keeping existing containers running."
        echo "Your installation will continue to use the current image versions."
    fi
else
    # Fresh installation - generate and set password
    password=$(tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 16)
    
    # Pull latest images first
    echo
    echo "Pulling latest Docker images..."
    cd "$ACTUAL_HOME/ubersdr"

    sudo -E USER="$ACTUAL_USER" GOTTY_USER="$ACTUAL_USER" HOME="$ACTUAL_HOME" HOSTNAME="$ACTUAL_HOSTNAME" docker compose "${COMPOSE_FILES[@]}" pull

    # Clean up any existing containers and network (allow failures)
    echo "Stopping any existing containers..."
    sudo -E USER="$ACTUAL_USER" GOTTY_USER="$ACTUAL_USER" HOME="$ACTUAL_HOME" HOSTNAME="$ACTUAL_HOSTNAME" docker compose "${COMPOSE_FILES[@]}" down 2>/dev/null || true

    echo "Pruning dangling Docker images..."
    sudo docker image prune -f || true

    # Start Docker containers with the generated password
    echo "Starting UberSDR containers..."
    export ADMIN_PASSWORD="$password"
    sudo -E USER="$ACTUAL_USER" GOTTY_USER="$ACTUAL_USER" HOME="$ACTUAL_HOME" HOSTNAME="$ACTUAL_HOSTNAME" ADMIN_PASSWORD="$password" docker compose "${COMPOSE_FILES[@]}" up -d
    
    # Verify containers started successfully before creating marker
    echo "Verifying container startup..."
    sleep 5  # Give containers time to initialize
    
    # Check if all required containers are running
    if sudo -E USER="$ACTUAL_USER" GOTTY_USER="$ACTUAL_USER" HOME="$ACTUAL_HOME" HOSTNAME="$ACTUAL_HOSTNAME" docker compose "${COMPOSE_FILES[@]}" ps --status running | grep -q "ka9q-radio" && \
       sudo -E USER="$ACTUAL_USER" GOTTY_USER="$ACTUAL_USER" HOME="$ACTUAL_HOME" HOSTNAME="$ACTUAL_HOSTNAME" docker compose "${COMPOSE_FILES[@]}" ps --status running | grep -q "ka9q_ubersdr"; then
        echo "Containers started successfully."
        
        # Wait for ubersdr to become healthy (up to 60 seconds)
        echo "Waiting for UberSDR to become healthy..."
        for i in {1..12}; do
            if sudo docker inspect --format='{{.State.Health.Status}}' ka9q_ubersdr 2>/dev/null | grep -q "healthy"; then
                echo "UberSDR is healthy!"
                # Create installed marker file only after successful verification
                sudo -u "$ACTUAL_USER" touch "$ACTUAL_HOME/ubersdr/installed"
                break
            fi
            if [ $i -eq 12 ]; then
                echo "Warning: UberSDR did not become healthy within 60 seconds."
                echo "Installation may have issues. Marker file NOT created."
                echo "You can re-run this script to try again with a new password."
                exit 1
            fi
            sleep 5
        done
    else
        echo "Error: Required containers failed to start."
        echo "Marker file NOT created. You can re-run this script to try again."
        exit 1
    fi
fi

# The udev rule normally catches the bridge "docker compose up" has just created.
# This covers the first run, when the rule did not exist yet, and hosts without udev.
# Never fatal, and bounded in time: the update carries on whatever happens here.
sudo timeout 60 /usr/local/sbin/ubersdr-mcast-querier || \
    echo "Warning: could not turn on the IGMP querier for UberSDR's Docker network."

# Create FFTW Wisdom only when --generate-wisdom is specified
if [ $GENERATE_WISDOM -eq 1 ]; then
    WISDOM_FILE="/var/lib/docker/volumes/ubersdr_radiod-data/_data/wisdom"
    echo
    echo "Generating FFTW Wisdom (--generate-wisdom)..."
    if sudo test -f "$WISDOM_FILE"; then
        echo "Moving existing wisdom file to /tmp/..."
        sudo mv "$WISDOM_FILE" /tmp/
    fi
    echo "Creating FFTW Wisdom... This will take several minutes, if not hours. Grab a beer and be patient. DO NOT CLOSE YOUR SSH SESSION/TERMINAL!"
    # rof3240000: RX888 MkII at 129.6 MHz
    if sudo fftwf-wisdom -v -T 1 -o "$WISDOM_FILE" \
        rof1620000 rof810000 cob162000 cob81000 cob40500 cob32400 \
        cob16200 cob9600 cob8100 cob6930 cob4860 cob4800 cob3240 cob3200 cob1920 cob1620 cob1600 \
        cob1200 cob960 cob810 cob800 cob600 cob480 cob405 cob400 cob320 cob300 cob205 cob200 cob160 cob85 cob45 cob15; then
        echo "FFTW Wisdom created successfully!"
    else
        echo "Warning: FFTW Wisdom creation failed, but installation will continue."
    fi
else
    echo
    echo "Skipping FFTW Wisdom generation."
    echo "Hint: Use --generate-wisdom to generate FFTW wisdom file."
fi

# Setup auto-update cron job
echo
echo "Setting up auto-update cron job..."
CRON_JOB='* * * * * [ -f $HOME/ubersdr/updater/latest ] && [ -s $HOME/ubersdr/updater/latest ] && sudo rm -f $HOME/ubersdr/updater/latest && curl -fsSL https://raw.githubusercontent.com/madpsy/ka9q_ubersdr/main/install-hub.sh | bash -s -- >> $HOME/ubersdr/update.log 2>&1'

# Check if cron job already exists
if sudo -u "$ACTUAL_USER" crontab -l 2>/dev/null | grep -q "ubersdr/updater/latest"; then
    echo "Auto-update cron job already exists."
else
    # Add cron job to existing crontab (or create new one if none exists)
    (sudo -u "$ACTUAL_USER" crontab -l 2>/dev/null || true; echo "$CRON_JOB") | sudo -u "$ACTUAL_USER" crontab -
    echo "Auto-update cron job installed. Updates will be checked every minute."
fi

# Update any installed addons. The update lock is closed for the child scripts
# (9>&-) so that nothing they leave running can keep holding it.
# This is best-effort: an addon that fails to
# update must never fail the hub installation itself. Skipped on a fresh
# install - nothing can be installed yet, so there is nothing to update.
ADDON_MANAGER="$ACTUAL_HOME/ubersdr/manage_addons.sh"
if [ "$FRESH_INSTALL" -eq 1 ]; then
    echo
    echo "Fresh installation - skipping addon update (no addons installed yet)."
elif [ -f "$ADDON_MANAGER" ]; then
    echo
    echo "Updating installed addons..."
    if HOME="$ACTUAL_HOME" bash "$ADDON_MANAGER" --update-all 9>&-; then
        echo "Addon update finished."
    else
        echo "Warning: one or more addons failed to update. Continuing anyway."
        echo "Run '$ADDON_MANAGER' to update them individually."
    fi
else
    echo
    echo "Skipping addon update: $ADDON_MANAGER not found."
fi

# Update CW Skimmer, which is installed separately from the addons and so is
# not covered by the addon manager. Same rules as the addons: skipped on a
# fresh install, and best-effort - a failed update must never fail the hub
# installation. Only updated when it is both installed and currently running,
# so an operator who deliberately stopped it does not get it started again.
CWSKIMMER_DIR="$ACTUAL_HOME/ubersdr/cwskimmer"
CWSKIMMER_UPDATER="$CWSKIMMER_DIR/update.sh"
if [ "$FRESH_INSTALL" -eq 1 ]; then
    echo
    echo "Fresh installation - skipping CW Skimmer update (not installed yet)."
elif [ -f "$CWSKIMMER_UPDATER" ] && [ -f "$CWSKIMMER_DIR/docker-compose.yml" ]; then
    # Running check mirrors the addon manager: ask compose first, then fall
    # back to the container name (the compose service sets container_name).
    CWSKIMMER_RUNNING=$(docker compose -f "$CWSKIMMER_DIR/docker-compose.yml" ps -q --status running 2>/dev/null) || CWSKIMMER_RUNNING=""
    if [ -z "$CWSKIMMER_RUNNING" ]; then
        CWSKIMMER_RUNNING=$(docker ps -q --filter "name=^/?cwskimmer\$" 2>/dev/null) || CWSKIMMER_RUNNING=""
    fi

    if [ -n "$CWSKIMMER_RUNNING" ]; then
        echo
        echo "Updating CW Skimmer..."
        if HOME="$ACTUAL_HOME" bash "$CWSKIMMER_UPDATER" 9>&-; then
            echo "CW Skimmer update finished."
        else
            echo "Warning: CW Skimmer failed to update. Continuing anyway."
            echo "Run '$CWSKIMMER_UPDATER' to update it manually."
        fi
    else
        echo
        echo "Skipping CW Skimmer update: installed but not running."
    fi
else
    echo
    echo "Skipping CW Skimmer update: not installed."
fi

echo
echo "=== Installation Complete ==="
echo
if [ -n "$password" ]; then
    echo "Your admin password is: $password"
    echo
fi

# Get the actual port from the running container or compose file
FINAL_PORT=$(docker port ka9q_ubersdr 8080 2>/dev/null | cut -d':' -f2)
if [ -z "$FINAL_PORT" ]; then
    # Fallback to reading from docker-compose.yml
    read FINAL_PORT _ < <(extract_ubersdr_ports "$ACTUAL_HOME/ubersdr/docker-compose.yml")
fi

echo "Access the web interface at: http://ubersdr.local:${FINAL_PORT}/admin.html"

# needrestart no longer stops at its "newer kernel" box, only prints it far up in
# the apt output, so repeat it here where it will be seen.
# KSTA 2 and 3 both mean a newer kernel is installed than the one running.
if command -v needrestart >/dev/null 2>&1; then
    KERNEL_STATUS=$(sudo needrestart -b -k 2>/dev/null) || KERNEL_STATUS=""
    if grep -Eq '^NEEDRESTART-KSTA: [23]$' <<<"$KERNEL_STATUS"; then
        KERNEL_NEW=$(sed -n 's/^NEEDRESTART-KEXP: //p' <<<"$KERNEL_STATUS")
        echo
        echo "Note: a newer kernel (${KERNEL_NEW:-unknown version}) is installed but $(uname -r) is still running."
        echo "Reboot when convenient to start using it: sudo reboot"
    fi
fi
echo
