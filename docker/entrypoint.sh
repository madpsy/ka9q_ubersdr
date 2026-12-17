#!/bin/bash
set -e

# Working directory is /app
# Config files are in /app/config (mounted as a volume)

# Function to merge missing keys from example config into user config
merge_config_keys() {
    local user_config="$1"
    local example_config="$2"
    local config_name="$3"

    if [ -f "$user_config" ] && [ -f "$example_config" ]; then
        echo "Checking $config_name for missing keys..."

        # Create backup with timestamp
        local backup_file="${user_config}.backup.$(date +%Y%m%d_%H%M%S)"
        cp "$user_config" "$backup_file"
        echo "Created backup: $backup_file"

        # Merge configs: example provides defaults, user config overrides
        # Strip comments to prevent exponential duplication on repeated merges
        local temp_file="${user_config}.tmp"
        if yq eval-all '(select(fileIndex == 0) | ... comments="") * (select(fileIndex == 1) | ... comments="")' "$example_config" "$user_config" > "$temp_file" 2>/dev/null; then
            # Verify the merged file is valid YAML
            if yq eval '.' "$temp_file" > /dev/null 2>&1; then
                # Check if there are actual differences
                if ! diff -q "$user_config" "$temp_file" > /dev/null 2>&1; then
                    mv "$temp_file" "$user_config"
                    echo "✓ $config_name updated with missing keys from example"
                else
                    rm -f "$temp_file"
                    echo "✓ $config_name is up to date"
                fi
            else
                echo "⚠ Warning: Merged config validation failed, keeping original"
                rm -f "$temp_file"
            fi
        else
            echo "⚠ Warning: Config merge failed for $config_name, keeping original"
            rm -f "$temp_file"
        fi
    fi
}

# Function to clean up old backup files
cleanup_old_backups() {
    echo "Cleaning up backup files older than 1 week..."
    # Find and delete .backup.* files older than 7 days in /app/config
    find /app/config -name "*.backup.*" -type f -mtime +7 -delete 2>/dev/null || true
    echo "✓ Old backups cleaned up"
}

# Function to initialize config files from examples if they don't exist
initialize_configs() {
    echo "Checking configuration files in /app/config..."

    # Create config directory if it doesn't exist
    mkdir -p /app/config

    # Clean up old backup files
    cleanup_old_backups
    
    # Copy example configs from /etc/ka9q_ubersdr if they don't exist in /app/config
    if [ ! -f "/app/config/config.yaml" ]; then
        echo "Initializing config.yaml from example..."
        cp /etc/ka9q_ubersdr/config.yaml.example /app/config/config.yaml
    else
        # Merge missing keys from example into existing config
        merge_config_keys "/app/config/config.yaml" "/etc/ka9q_ubersdr/config.yaml.example" "config.yaml"
    fi
    
    # For array-based configs (bands, bookmarks, extensions), only initialize if missing
    # Don't merge these as they contain user-defined lists that shouldn't be auto-updated
    if [ ! -f "/app/config/bands.yaml" ]; then
        echo "Initializing bands.yaml from example..."
        cp /etc/ka9q_ubersdr/bands.yaml.example /app/config/bands.yaml
    else
        echo "✓ bands.yaml exists (user-managed, not auto-merged)"
    fi

    if [ ! -f "/app/config/bookmarks.yaml" ]; then
        echo "Initializing bookmarks.yaml from example..."
        cp /etc/ka9q_ubersdr/bookmarks.yaml.example /app/config/bookmarks.yaml
    else
        echo "✓ bookmarks.yaml exists (user-managed, not auto-merged)"
    fi

    if [ ! -f "/app/config/extensions.yaml" ]; then
        echo "Initializing extensions.yaml from example..."
        cp /etc/ka9q_ubersdr/extensions.yaml.example /app/config/extensions.yaml
    else
        echo "✓ extensions.yaml exists (user-managed, not auto-merged)"
    fi

    if [ ! -f "/app/config/addons.yaml" ]; then
        echo "Initializing addons.yaml from example..."
        cp /etc/ka9q_ubersdr/addons.yaml.example /app/config/addons.yaml
    else
        echo "✓ addons.yaml exists (user-managed, not auto-merged)"
    fi

    # custom-links.json: user-managed (like bookmarks/addons), copy-only on first run.
    # Merging is not appropriate here — it's a JSON array with no natural merge key,
    # and the admin UI is the correct tool for managing this file.
    if [ ! -f "/app/config/custom-links.json" ]; then
        echo "Initializing custom-links.json from example..."
        cp /etc/ka9q_ubersdr/custom-links.json.example /app/config/custom-links.json
    else
        echo "✓ custom-links.json exists (user-managed, not auto-merged)"
    fi

    if [ ! -f "/app/config/notifications.yaml" ]; then
        echo "Initializing notifications.yaml from example..."
        cp /etc/ka9q_ubersdr/notifications.yaml.example /app/config/notifications.yaml
    else
        echo "✓ notifications.yaml exists (user-managed, not auto-merged)"
    fi

    if [ ! -f "/app/config/decoder.yaml" ]; then
        echo "Initializing decoder.yaml from example..."
        cp /etc/ka9q_ubersdr/decoder.yaml.example /app/config/decoder.yaml
    else
        # Merge missing keys from example into existing config (like config.yaml)
        merge_config_keys "/app/config/decoder.yaml" "/etc/ka9q_ubersdr/decoder.yaml.example" "decoder.yaml"
    fi

    if [ ! -f "/app/config/cwskimmer.yaml" ]; then
        echo "Initializing cwskimmer.yaml from example..."
        cp /etc/ka9q_ubersdr/cwskimmer.yaml.example /app/config/cwskimmer.yaml
    else
        # Merge missing keys from example into existing config (like config.yaml)
        merge_config_keys "/app/config/cwskimmer.yaml" "/etc/ka9q_ubersdr/cwskimmer.yaml.example" "cwskimmer.yaml"
    fi

    if [ ! -f "/app/config/rotator_schedule.yaml" ]; then
        echo "Initializing rotator_schedule.yaml from example..."
        cp /etc/ka9q_ubersdr/rotator_schedule.yaml.example /app/config/rotator_schedule.yaml
    else
        # Merge missing keys from example into existing config (like config.yaml)
        merge_config_keys "/app/config/rotator_schedule.yaml" "/etc/ka9q_ubersdr/rotator_schedule.yaml.example" "rotator_schedule.yaml"
    fi

    # ui.yaml: merge (not just copy) so new options added to the example
    # (e.g. a new palette or meter mode) automatically appear in the user's config.
    # The yq * merge operator preserves user values for existing keys and appends
    # new entries to available[] arrays, which is exactly what we need.
    if [ ! -f "/app/config/ui.yaml" ]; then
        echo "Initializing ui.yaml from example..."
        cp /etc/ka9q_ubersdr/ui.yaml.example /app/config/ui.yaml
    else
        # ui.v2_interface is true in the example so a new installation lands on
        # the v2 interface. For an existing receiver the merge below would push
        # that default in and move its users to a different front end on a
        # routine upgrade, so pin the key to false first whenever the operator
        # has never set it. The admin UI toggle turns it on when they choose to.
        if command -v yq > /dev/null 2>&1; then
            if [ "$(yq eval '.ui | has("v2_interface")' /app/config/ui.yaml 2>/dev/null)" != "true" ]; then
                echo "Existing ui.yaml has no v2_interface — keeping the classic interface (toggle it in Admin → UI)"
                yq eval -i '.ui.v2_interface = false' /app/config/ui.yaml || true
            fi
        fi
        # Merge: example provides new options, user config preserves chosen defaults
        merge_config_keys "/app/config/ui.yaml" "/etc/ka9q_ubersdr/ui.yaml.example" "ui.yaml"
    fi

    # Initialize CTY directory if it doesn't exist
    if [ ! -d "/app/config/cty" ]; then
        echo "Initializing cty directory..."
        mkdir -p /app/config/cty
        if [ -f "/etc/ka9q_ubersdr/cty/cty.dat" ]; then
            cp /etc/ka9q_ubersdr/cty/cty.dat /app/config/cty/cty.dat
            echo "✓ cty.dat copied from image"
        fi
        if [ -f "/etc/ka9q_ubersdr/cty/cty_iso2_map.json" ]; then
            cp /etc/ka9q_ubersdr/cty/cty_iso2_map.json /app/config/cty/cty_iso2_map.json
            echo "✓ cty_iso2_map.json copied from image"
        fi
    else
        # Check if cty.dat exists, if not copy from image
        if [ ! -f "/app/config/cty/cty.dat" ] && [ -f "/etc/ka9q_ubersdr/cty/cty.dat" ]; then
            echo "Copying cty.dat from image..."
            cp /etc/ka9q_ubersdr/cty/cty.dat /app/config/cty/cty.dat
            echo "✓ cty.dat copied"
        else
            echo "✓ cty.dat exists"
        fi
        # Always sync cty_iso2_map.json from image (it's generated, not user-edited)
        if [ -f "/etc/ka9q_ubersdr/cty/cty_iso2_map.json" ]; then
            cp /etc/ka9q_ubersdr/cty/cty_iso2_map.json /app/config/cty/cty_iso2_map.json
            echo "✓ cty_iso2_map.json synced from image"
        fi
    fi

    # Always sync Natural Earth country boundary dataset from image.
    # This is a static read-only dataset (not user-editable) so we always
    # overwrite from the image to pick up updates on container restart.
    if [ -d "/etc/ka9q_ubersdr/natural_earth" ]; then
        mkdir -p /app/config/natural_earth
        for f in /etc/ka9q_ubersdr/natural_earth/*.geojson; do
            [ -f "$f" ] || continue
            fname=$(basename "$f")
            cp "$f" "/app/config/natural_earth/$fname"
        done
        echo "✓ Natural Earth dataset synced from image"
    fi
}

# Function to update admin password in config.yaml
update_admin_password() {
    # Read current password from config
    CURRENT_PASSWORD=$(grep "password:" /app/config/config.yaml | sed 's/.*password: *"\?\([^"]*\)"\?.*/\1/')

    if [ -n "$ADMIN_PASSWORD" ]; then
        # Always use env var if provided
        echo "ADMIN_PASSWORD environment variable detected"
        echo "Updating admin password in config file..."
        yq eval -i '.admin.password = env(ADMIN_PASSWORD)' /app/config/config.yaml
        echo "Admin password updated successfully"
    elif [ "$CURRENT_PASSWORD" = "mypassword" ] || [ -z "$CURRENT_PASSWORD" ]; then
        # Only generate random password if it's still the default or empty
        echo "Default password detected, generating random password for security"
        RANDOM_PASSWORD=$(head /dev/urandom | tr -dc A-Za-z0-9 | head -c 16)
        export RANDOM_PASSWORD
        yq eval -i '.admin.password = env(RANDOM_PASSWORD)' /app/config/config.yaml
        echo "Generated random admin password: $RANDOM_PASSWORD"
        echo "(Set ADMIN_PASSWORD env var to use a custom password)"
    else
        # Password has been manually changed, leave it alone
        echo "Custom password detected in config, leaving unchanged"
    fi
}

# Function to detect the appropriate network interface for multicast
detect_bridge_interface() {
    # With bridge networking, container has eth0 as the primary interface
    # This is the Docker bridge network interface
    local iface="eth0"
    
    if ip addr show eth0 2>/dev/null | grep -q "inet "; then
        echo "Detected bridge interface: $iface" >&2
    else
        # Fallback: find first non-loopback interface with an IP address
        iface=$(ip -o addr show | grep -v "lo:" | grep "inet " | head -1 | awk '{print $2}')
        if [ -n "$iface" ]; then
            echo "Detected interface with IP: $iface" >&2
        else
            # Last resort: use empty (all interfaces)
            iface=""
            echo "Warning: Could not detect specific interface, will use all interfaces" >&2
        fi
    fi
    
    echo "$iface"
}

# Function to fix Docker networking settings in config.yaml
fix_docker_networking() {
    echo "Configuring for Docker bridge networking..."
    
    # Detect the bridge interface (should be eth0 in bridge mode)
    local bridge_iface=$(detect_bridge_interface)
    
    if [ -n "$bridge_iface" ]; then
        echo "Using bridge interface: $bridge_iface"
        # Set the interface in config - only modify radiod.interface, not multicast_relay settings
        yq eval -i '.radiod.interface = "'$bridge_iface'"' /app/config/config.yaml
        
        # Enable allmulticast on the interface
        echo "Enabling allmulticast on $bridge_iface..."
        ip link set $bridge_iface allmulticast on 2>/dev/null || echo "Warning: Could not enable allmulticast (may already be enabled)"
        
        # Add multicast route for 239.0.0.0/8 (administratively scoped multicast)
        echo "Adding multicast route..."
        ip route add 239.0.0.0/8 dev $bridge_iface 2>/dev/null || echo "Multicast route already exists"
    else
        echo "Using all interfaces for multicast"
        # Fix interface to listen on all interfaces - only modify radiod.interface
        yq eval -i '.radiod.interface = ""' /app/config/config.yaml
    fi
    
    echo "Docker bridge networking configuration applied"
}

# Migrate noisefloor bands against the example config, matching by name:
#   - a band in both files has its fields overwritten with the canonical example values
#   - a band only in the example is appended to the user config
#   - a band only in the user config is left alone
# This corrects stale defaults from older installs, and lets a band added upstream
# (6m, 2200m, 630m) reach an existing install, without touching operator-added bands.
# The generic merge_config_keys pass cannot do the second part: yq's `*` replaces
# arrays wholesale with the right-hand side, so noisefloor.bands never gains entries
# there -- the user's list always wins entire.
migrate_noisefloor_bands() {
    local user_config="/app/config/config.yaml"
    local example_config="/etc/ka9q_ubersdr/config.yaml.example"

    if [ ! -f "$user_config" ] || [ ! -f "$example_config" ]; then
        return
    fi

    echo "Migrating noisefloor bands to match example config..."

    local updated=0
    local added=0
    while IFS= read -r name; do
        [ -z "$name" ] && continue

        # Read canonical values from example
        local start end cf bc bb ft8
        start=$(yq eval ".noisefloor.bands[] | select(.name == \"$name\") | .start"            "$example_config")
        end=$(yq eval   ".noisefloor.bands[] | select(.name == \"$name\") | .end"              "$example_config")
        cf=$(yq eval    ".noisefloor.bands[] | select(.name == \"$name\") | .center_frequency" "$example_config")
        bc=$(yq eval    ".noisefloor.bands[] | select(.name == \"$name\") | .bin_count"        "$example_config")
        bb=$(yq eval    ".noisefloor.bands[] | select(.name == \"$name\") | .bin_bandwidth"    "$example_config")
        ft8=$(yq eval   ".noisefloor.bands[] | select(.name == \"$name\") | .ft8_frequency"    "$example_config")

        # Check if this band name exists in the user config
        local count
        count=$(yq eval ".noisefloor.bands[] | select(.name == \"$name\") | .name" "$user_config" 2>/dev/null | wc -l)
        if [ "$count" -gt 0 ]; then
            # Build the yq expression; only set ft8_frequency if the example has one
            local expr
            expr="(.noisefloor.bands[] | select(.name == \"$name\") | .start) = $start |
                  (.noisefloor.bands[] | select(.name == \"$name\") | .end) = $end |
                  (.noisefloor.bands[] | select(.name == \"$name\") | .center_frequency) = $cf |
                  (.noisefloor.bands[] | select(.name == \"$name\") | .bin_count) = $bc |
                  (.noisefloor.bands[] | select(.name == \"$name\") | .bin_bandwidth) = $bb"
            if [ -n "$ft8" ] && [ "$ft8" != "null" ]; then
                expr="$expr | (.noisefloor.bands[] | select(.name == \"$name\") | .ft8_frequency) = $ft8"
            fi

            if yq eval -i "$expr" "$user_config" 2>/dev/null; then
                echo "  ✓ Updated noisefloor band: $name"
                updated=$((updated + 1))
            else
                echo "  ⚠ Warning: Failed to update noisefloor band: $name"
            fi
        else
            # Not in the user config at all -- a band added to the example after
            # this config.yaml was written. Append it with the example's values;
            # the list is appended to rather than sorted, since the UI orders
            # bands by frequency itself and the file order is only cosmetic.
            local entry
            entry="{\"name\": \"$name\", \"start\": $start, \"end\": $end, \"center_frequency\": $cf, \"bin_count\": $bc, \"bin_bandwidth\": $bb"
            if [ -n "$ft8" ] && [ "$ft8" != "null" ]; then
                entry="$entry, \"ft8_frequency\": $ft8"
            fi
            entry="$entry}"

            if yq eval -i ".noisefloor.bands += [$entry]" "$user_config" 2>/dev/null; then
                echo "  + Added noisefloor band: $name"
                added=$((added + 1))
            else
                echo "  ⚠ Warning: Failed to add noisefloor band: $name"
            fi
        fi
    done < <(yq eval '.noisefloor.bands[].name' "$example_config" 2>/dev/null)

    if [ "$updated" -gt 0 ] || [ "$added" -gt 0 ]; then
        echo "✓ Noisefloor band migration complete ($updated band(s) updated, $added added)"
    else
        echo "✓ Noisefloor bands are up to date"
    fi
}

# audio.opus.complexity's default moved from 5 to 3, which costs about half the
# CPU per Opus listener. An existing config.yaml has the old default written out,
# and merge_config_keys never overrides a value that is there, so it would stay at
# 5. Move a 5 to 3 once: the marker keeps this from running again, so an operator
# who chooses 5 afterwards keeps it. Never fatal: the server starts either way.
migrate_opus_complexity() {
    local user_config="/app/config/config.yaml"
    local marker="/app/config/.opus-complexity-default-3"

    [ -f "$marker" ] && return 0
    command -v yq > /dev/null 2>&1 || return 0

    if [ "$(yq eval '.audio.opus.complexity' "$user_config" 2>/dev/null)" = "5" ]; then
        cp "$user_config" "${user_config}.backup.opus-complexity.$(date +%Y%m%d_%H%M%S)" || return 0
        if yq eval -i '.audio.opus.complexity = 3' "$user_config" 2>/dev/null; then
            echo "✓ audio.opus.complexity 5 -> 3, the new default (about half the CPU per Opus listener)"
        else
            echo "⚠ Warning: could not move audio.opus.complexity from 5 to 3; leaving it at 5"
            return 0
        fi
    fi
    touch "$marker" 2> /dev/null || true
}

# Initialize configuration files
initialize_configs

# Apply Docker networking fixes and admin password
if [ -f "/app/config/config.yaml" ]; then
    fix_docker_networking
    update_admin_password
    migrate_noisefloor_bands
    migrate_opus_complexity || true
else
    echo "Warning: Config file not found at /app/config/config.yaml"
fi

# Trigger radiod restart on ubersdr startup
if [ "$1" = "ka9q_ubersdr" ]; then
    echo "Triggering radiod restart for clean state..."
    mkdir -p /var/run/restart-trigger
    
    # Record our startup time
    MY_START_TIME=$(date +%s)
    echo "$MY_START_TIME" > /var/run/restart-trigger/ubersdr-startup-time
    
    # Trigger radiod restart
    touch /var/run/restart-trigger/restart
    echo "Waiting 5 seconds for radiod to restart..."
    sleep 5
    
    # Start background watcher for radiod restarts
    (
        while true; do
            if [ -f /var/run/restart-trigger/restart-ubersdr ]; then
                # Read radiod's startup time
                if [ -f /var/run/restart-trigger/radiod-startup-time ]; then
                    RADIOD_START_TIME=$(cat /var/run/restart-trigger/radiod-startup-time)
                    
                    # Calculate time difference (in seconds)
                    TIME_DIFF=$((RADIOD_START_TIME - MY_START_TIME))
                    
                    # If radiod started within 2 minutes (120 seconds) of us, ignore it
                    # Use absolute value for comparison
                    if [ "$TIME_DIFF" -ge -120 ] && [ "$TIME_DIFF" -le 120 ]; then
                        echo "Radiod restart within 2 minutes of ubersdr startup (${TIME_DIFF}s), ignoring"
                        rm -f /var/run/restart-trigger/restart-ubersdr
                    else
                        # Radiod restarted independently (outside the 2-minute window)
                        echo "Radiod restarted independently (${TIME_DIFF}s difference), restarting ubersdr..."
                        rm -f /var/run/restart-trigger/restart-ubersdr
                        kill -TERM 1 || kill -KILL 1
                        exit 0
                    fi
                else
                    # No timestamp file, just remove trigger
                    rm -f /var/run/restart-trigger/restart-ubersdr
                fi
            fi
            sleep 0.5
        done
    ) &
fi

# If the command is ka9q_ubersdr, add the -config-dir flag.
if [ "$1" = "ka9q_ubersdr" ]; then
    shift
    exec ka9q_ubersdr -config-dir /app/config "$@"
else
    # Execute the command as-is
    exec "$@"
fi