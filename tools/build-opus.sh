#!/bin/sh
# Build the vendored libopus (third_party/opus) as a static library for the
# machine this runs on, and install it under PREFIX with a pkg-config file.
#
#   tools/build-opus.sh /opt/opus
#   PKG_CONFIG_PATH=/opt/opus/lib/pkgconfig go build -tags "opus nolibopusfile" .
#
# The Docker image does exactly that, once per architecture. Without it, a plain
# `go build` links the system libopus as it always has.
#
# Why vendor at all: every Opus listener has its own encoder, and encoding is a
# large share of what each listener costs. Built here for the CPUs the images
# run on, 1.5.2 encodes a listener's audio about 17% faster on amd64 and 9%
# faster on arm64 (Raspberry Pi 5) than the distribution's 1.4. See
# third_party/opus/UBERSDR.md for the measurements and for what was changed.
#
# Compiler flags by architecture:
#   x86_64   -O3 -march=x86-64-v3. The amd64 images already require x86-64-v3
#            (the Go binary is built with GOAMD64=v3, and install-hub.sh refuses
#            a CPU without AVX2), so this asks nothing new of the hardware. -O3
#            alone gains nothing measurable there; the AVX2/FMA code is the win.
#   aarch64  -O3. Runs on any 64-bit ARM, the Pi 4 included: NEON is part of
#            the base architecture and libopus uses it unasked.
#   other    -O2, libopus's own default.
#
# Every symbol is built hidden (-fvisibility=hidden, and OPUS_EXPORT emptied so
# the API functions are too). They still link into the binary -- visibility only
# governs what a finished binary exports -- but Go's external linker exports
# the executable's global symbols, and an exported opus_* would take the place of
# a system libopus's own functions in any library loaded alongside it. Hidden,
# the two can never meet.
set -eu

PREFIX=${1:?usage: $0 PREFIX}
SRC=$(cd "$(dirname "$0")/../third_party/opus" && pwd)
JOBS=$(nproc 2>/dev/null || echo 4)

case "$(uname -m)" in
x86_64 | amd64) ARCH_CFLAGS="-O3 -march=x86-64-v3" ;;
aarch64 | arm64) ARCH_CFLAGS="-O3" ;;
*) ARCH_CFLAGS="-O2" ;;
esac

BUILD=$(mktemp -d)
trap 'rm -rf "$BUILD"' EXIT

# Out of tree, so the vendored source stays exactly as committed.
# --disable-maintainer-mode because a git checkout gives every file the time of
# the checkout, in no particular order: with the rules to regenerate the build
# files left in, make finds Makefile.am "newer" than Makefile.in and calls for
# automake, which the build image does not have and the build does not need.
cd "$BUILD"
CFLAGS="$ARCH_CFLAGS -g -fvisibility=hidden -DOPUS_EXPORT=" \
	"$SRC/configure" --quiet \
	--prefix="$PREFIX" \
	--disable-shared --enable-static --with-pic \
	--disable-doc --disable-extra-programs \
	--disable-maintainer-mode
make -s -j"$JOBS" >/dev/null
make -s install >/dev/null

# Only the static library is installed, so its dependencies must come with it.
# pkg-config lists libm under Libs.private, which is read only for a static
# link it is asked about (--static); cgo never asks, so put it in Libs.
sed -i 's/^Libs: \(.*\)$/Libs: \1 -lm/' "$PREFIX/lib/pkgconfig/opus.pc"

echo "libopus $(sed -n 's/^Version: //p' "$PREFIX/lib/pkgconfig/opus.pc") built with $ARCH_CFLAGS into $PREFIX"
