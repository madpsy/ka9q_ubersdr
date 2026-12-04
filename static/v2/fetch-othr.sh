#!/usr/bin/env bash
# fetch-othr.sh — fetch the OTH radar canceller's WebAssembly module.
#
# The canceller (the OTH radar stage in the Noise panel, src/lib/othr/) is C++
# in a repository of its own, https://github.com/madpsy/ubersdr_othr, because
# it is also a command-line tool with nothing to do with this page. Its release
# carries othr-wasm.js: both builds of the module, SIMD and scalar, as base64
# in a JS module. This puts that file where src/lib/othr/processor.js imports
# it, src/lib/othr/othr-wasm.generated.js, which is not committed.
#
# Called by build.sh on every build, as build-js.sh fetches hamlib, and by
# test/run.sh when the file is not there yet.
#
#   ./fetch-othr.sh              fetch; if that fails and a copy from an
#                                earlier build is there, keep it and say so
#   ./fetch-othr.sh --if-missing do nothing if the file is already there
#
# OTHR_WASM_URL overrides the source, for a fork or a pinned release:
#   https://github.com/madpsy/ubersdr_othr/releases/download/<tag>/othr-wasm.js

set -euo pipefail

cd "$(dirname "$0")"

URL=${OTHR_WASM_URL:-https://github.com/madpsy/ubersdr_othr/releases/download/latest/othr-wasm.js}
OUT=src/lib/othr/othr-wasm.generated.js

if [[ ${1:-} == --if-missing && -s $OUT ]]; then exit 0; fi

TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
if curl -fsSL "$URL" -o "$TMP" && grep -q '^export const OTHR_WASM_SIMD = ' "$TMP"; then
    mv "$TMP" "$OUT"
    trap - EXIT
    echo "  fetched the OTH radar canceller → $OUT"
elif [[ -s $OUT ]]; then
    echo "  could not fetch $URL — using the copy already in $OUT" >&2
else
    echo "could not fetch $URL, and there is no earlier copy in $OUT" >&2
    echo "the v2 bundle needs it: check the network, or set OTHR_WASM_URL" >&2
    exit 1
fi
