#!/usr/bin/env bash
# The desktop client's own tests. Plain node, no dependencies — the modules
# under test are the ones that speak somebody else's protocol, which is where
# being wrong is silent.
set -euo pipefail
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "node not found" >&2; exit 1; }
node store.test.js
node deeplink.test.js
node chooser.test.js
node updates.test.js
node monitorserver.test.js
node proxy.test.js
node cacheversion.test.js
node tci.test.js
node slices.test.js
node tciserver.test.js
node tciport.test.js
node surface.test.js
node wsserver.test.js
node tuningrange.test.js
node omnirig.test.js
node flrig.test.js
node hid.test.js
node bluetooth.test.js
node devicepicker.test.js
# Runs the real whisper-helper where whisper/build.sh has built one, and says
# which tests it skipped where not.
node stt.test.js
