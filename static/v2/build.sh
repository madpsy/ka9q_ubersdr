#!/usr/bin/env bash
# build.sh — bundle the v2 frontend into static/v2/dist/
#
# Requires only esbuild, same as the repo's top-level build-js.sh. React comes
# from static/v2/vendor/ as UMD globals, so there is no npm install and no
# node_modules — `src/react.js` is the only file that touches those globals.
#
# Usage:
#   ./build.sh           production bundle (minified, no sourcemap)
#   ./build.sh --dev     unminified with an inline sourcemap
#   ./build.sh --watch   rebuild on change (implies --dev)

set -euo pipefail

cd "$(dirname "$0")"

ENTRY="src/main.jsx"
OUT="dist/v2.js"

MODE="prod"
for arg in "$@"; do
    case "$arg" in
        --dev) MODE="dev" ;;
        --watch) MODE="watch" ;;
        *) echo "unknown option: $arg" >&2; exit 2 ;;
    esac
done

if ! command -v esbuild >/dev/null 2>&1; then
    echo "esbuild not found — apt-get install esbuild, or npm i -g esbuild" >&2
    exit 1
fi

for f in vendor/react.production.min.js vendor/react-dom.production.min.js; do
    [[ -f "$f" ]] || { echo "missing $f — see vendor/README.md" >&2; exit 1; }
done

mkdir -p dist

# The OTH radar canceller's WebAssembly module is built elsewhere and fetched
# here — fetch-othr.sh says where and why. It lands in src/, since the main
# bundle imports it.
./fetch-othr.sh

# JSX is compiled to React.createElement calls against the imported binding in
# src/react.js; nothing is resolved from node_modules.
COMMON=(
    "$ENTRY"
    --bundle
    --format=iife
    --target=es2020
    --jsx=transform
    --jsx-factory=React.createElement
    --jsx-fragment=React.Fragment
    --loader:.js=js
    # The @font-face src urls in styles.css are server paths, not files to
    # bundle: the woff2 sit in v2/fonts/ and are served from there. Without this
    # esbuild tries to resolve them against the filesystem and fails the build.
    --external:/v2/fonts/*
    # Same for the flag font, which lives with v1's under static/fonts/ rather
    # than being copied here — both frontends then share one cached file.
    --external:/fonts/*
    --log-level=warning
    --outfile="$OUT"
)

# The panel runtime is a bundle of its own: it runs inside each custom panel's
# sandboxed frame rather than in the app, and srcdoc.js inlines it there. Same
# esbuild, same settings, one entry point.
RUNTIME=(
    src/panels/custom/runtime.entry.js
    --bundle
    --format=iife
    --target=es2020
    --log-level=warning
    --outfile=dist/panel-runtime.js
)

# The playground's worker, a bundle of its own for the same reason: it runs in
# a Worker, which loads a script by URL (src/playground/host.js).
PLAYGROUND=(
    src/playground/worker.entry.js
    --bundle
    --format=iife
    --target=es2020
    --log-level=warning
    --outfile=dist/playground-worker.js
)

# The speech-to-text worker, for the same reason: the browser's own Whisper
# runs in a Worker (src/extensions/whisper/engines/wasm.js), and loads the
# WebAssembly module itself from whisper/, which is committed rather than built
# here — see clients/electron/whisper/build.sh --only=wasm.
WHISPER=(
    src/extensions/whisper/wasm/worker.entry.js
    --bundle
    --format=iife
    --target=es2020
    --log-level=warning
    --outfile=dist/whisper-worker.js
)

# The audio classifier's worker (src/lib/audioClass/), for the same reason. It
# carries the WebAssembly module (src/lib/audioClass/audioclass-wasm.generated.js,
# from native/audioclass/build.sh) and fetches the model, which is
# committed in audioclass/.
AUDIOCLASS=(
    src/lib/audioClass/worker.entry.js
    --bundle
    --format=iife
    --target=es2020
    --log-level=warning
    --outfile=dist/audioclass-worker.js
)

# HamNoise's worker (src/lib/hamnoise/), for the same reason: the client noise
# stage posts audio to it so the model never runs on the page's thread. It
# carries no module; it is handed the model's bytes, which are committed in
# hamnoise/ and fetched by the page only when the engine is chosen.
HAMNOISE=(
    src/lib/hamnoise/worker.entry.js
    --bundle
    --format=iife
    --target=es2020
    --log-level=warning
    --outfile=dist/hamnoise-worker.js
)

# The CW graph's decoder (src/compat/cwGraphDecoder/): the panel, for
# extensions/cw-spots/graph.html, which is not part of the app and loads it by
# URL; and its worker, which runs the CW neural network. The worker is an ES
# module, because the network's loader (cwnn/cwnn.mjs, committed rather than
# built here; cwnn/README.md says where from) is one: it is imported where it
# is served rather than bundled, so it finds its .wasm beside itself.
CWGRAPH=(
    src/compat/cwGraphDecoder/panel.entry.js
    --bundle
    --format=iife
    --target=es2020
    --log-level=warning
    --outfile=dist/cw-graph-decoder.js
)
CWNN=(
    src/compat/cwGraphDecoder/worker.entry.js
    --bundle
    --format=esm
    --target=es2020
    --external:/v2/cwnn/*
    --log-level=warning
    --outfile=dist/cwnn-worker.js
)

# The names a manifest may use, for the admin editor to check one against.
#
# Generated from the source rather than written out again: the icon keys and the
# group ids are a published contract — a manifest out on the collector names one
# — and a hand-kept copy of them has already been wrong twice. test/custompanels
# pins this against the modules themselves, so a drift fails there rather than
# misleading an author.
panel_meta() {
    mkdir -p dist
    {
        printf '{\n  "icons": [\n'
        grep -oE '^    [A-Z][A-Za-z0-9]*: \(p\)' src/components/icons.jsx \
            | sed -E 's/^    ([A-Za-z0-9]+).*/    "\1",/' | sed '$ s/,$//'
        printf '  ],\n  "groups": [\n'
        grep -oE "^        id: '[a-z]+'," src/panels/groups.jsx \
            | sed -E "s/.*id: '([a-z]+)',/    \"\1\",/" | sed '$ s/,$//'
        # The names already taken. Nothing stops a custom panel reusing one —
        # ids cannot collide, titles can — but two rows called "Signal" in the
        # layout manager is something the editor should warn about rather than
        # let an operator discover.
        printf '  ],\n  "titles": [\n'
        grep -oE "title: '[^']+'" src/panels/registry.jsx \
            | sed -E "s/title: '(.*)'/    \"\1\",/" | sort -u | sed '$ s/,$//'
        printf '  ]\n}\n'
    } > dist/panel-meta.json
}

case "$MODE" in
    prod)
        esbuild "${COMMON[@]}" --minify
        esbuild "${RUNTIME[@]}" --minify
        esbuild "${PLAYGROUND[@]}" --minify
        esbuild "${WHISPER[@]}" --minify
        esbuild "${AUDIOCLASS[@]}" --minify
        esbuild "${HAMNOISE[@]}" --minify
        esbuild "${CWGRAPH[@]}" --minify
        esbuild "${CWNN[@]}" --minify
        panel_meta
        echo "built $OUT ($(numfmt --to=iec < <(wc -c < "$OUT"))), dist/panel-runtime.js, dist/playground-worker.js, dist/whisper-worker.js, dist/audioclass-worker.js, dist/hamnoise-worker.js, dist/cw-graph-decoder.js, dist/cwnn-worker.js and dist/v2.css"
        ;;
    dev)
        esbuild "${COMMON[@]}" --sourcemap=inline
        esbuild "${RUNTIME[@]}" --sourcemap=inline
        esbuild "${PLAYGROUND[@]}" --sourcemap=inline
        esbuild "${WHISPER[@]}" --sourcemap=inline
        esbuild "${AUDIOCLASS[@]}" --sourcemap=inline
        esbuild "${HAMNOISE[@]}" --sourcemap=inline
        esbuild "${CWGRAPH[@]}" --sourcemap=inline
        esbuild "${CWNN[@]}" --sourcemap=inline
        panel_meta
        echo "built $OUT, dist/panel-runtime.js, dist/playground-worker.js, dist/whisper-worker.js, dist/audioclass-worker.js, dist/hamnoise-worker.js, dist/cw-graph-decoder.js and dist/cwnn-worker.js (dev)"
        ;;
    watch)
        esbuild "${RUNTIME[@]}" --sourcemap=inline
        esbuild "${PLAYGROUND[@]}" --sourcemap=inline
        esbuild "${WHISPER[@]}" --sourcemap=inline
        esbuild "${AUDIOCLASS[@]}" --sourcemap=inline
        esbuild "${HAMNOISE[@]}" --sourcemap=inline
        esbuild "${CWGRAPH[@]}" --sourcemap=inline
        esbuild "${CWNN[@]}" --sourcemap=inline
        panel_meta
        esbuild "${COMMON[@]}" --sourcemap=inline --watch
        ;;
esac
