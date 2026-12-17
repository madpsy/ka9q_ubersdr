# libopus, as vendored in UberSDR

The Opus codec from <https://opus-codec.org>, release **1.5.2**
(`opus-1.5.2.tar.gz` from `https://downloads.xiph.org/releases/opus/`), BSD-licensed: see
`COPYING`. It encodes every Opus listener's audio. `tools/build-opus.sh` builds it, and the Docker
image links it statically in place of the system libopus.

## Why it is vendored

Every Opus listener has an encoder of its own, so encoding is paid once per listener, and it is a
large part of what a listener costs. Vendoring lets us choose the release and how it is compiled
instead of taking whatever the distribution ships, and leaves room to change the encoder itself.

Measured on 12 kHz mono audio at complexity 3 and 48 kbit/s, which is the listener configuration,
in microseconds per 20 ms frame:

| Build | i7-6700 (amd64) | Raspberry Pi 5 (arm64) |
| --- | --- | --- |
| Ubuntu 24.04 libopus 1.4 (the image's previous library) | 38.4 | 37.6 |
| 1.5.2, -O2 | 37.0 | 35.9 |
| 1.5.2, -O3 | 37.7 | 34.4 |
| 1.5.2, -O3 -march=x86-64-v3 | 31.6 | |

So `-march=x86-64-v3` on amd64, where the images already require it, and `-O3` on arm64. libopus's
own run-time CPU detection still picks its SSE/AVX2 and NEON paths, as it always did.

## Changes from the release

The bitstream is untouched: what this library encodes is standard Opus, and any decoder plays it.

- **Removed** the neural-network weight files, 17 MB of the 23 MB source:
  `dnn/pitchdnn_data.c`, `dnn/plc_data.c`, `dnn/lace_data.c`, `dnn/nolace_data.c`,
  `dnn/fargan_data.c`, `dnn/dred_rdovae_enc_data.c` and `dnn/dred_rdovae_dec_data.c`. They serve
  deep packet-loss concealment, DRED and OSCE, which are off unless configured in
  (`--enable-deep-plc`, `--enable-dred`, `--enable-osce`). Turning one of those on would need the
  files back from the release tarball.
- **Version** reads `1.5.2-ubersdr`, so the running server shows which library it has: UberSDR logs
  `Opus: libopus 1.5.2-ubersdr` at start. Changed in `package_version`, and in `configure`
  (`PACKAGE_VERSION`, `PACKAGE_STRING` and automake's `VERSION`), since the release ships
  `configure` already generated and does not read `package_version` when run.

## How it is built

`tools/build-opus.sh PREFIX` configures out of tree, so this directory stays exactly as committed:
static only, position-independent, maintainer mode off (a git checkout's timestamps would otherwise
send make looking for automake), every symbol hidden. It installs to PREFIX with a pkg-config file
the Go binding finds through `PKG_CONFIG_PATH`. See the script for the reasons behind each flag.

## Updating

Unpack the new release over this directory, delete the same weight files, re-apply the version
change in `package_version` and `configure`, update this file, and re-run the encoder benchmark
before and after.
