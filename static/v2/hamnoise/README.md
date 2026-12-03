# HamNoise models

Served at `/v2/hamnoise/` to the client NR's HamNoise engine (`src/lib/hamnoise/`), a neural
denoiser for ham audio that runs in the listener's browser.

| File | What it is | SHA-256 |
|---|---|---|
| `denoise-cw.wasm` | The two CW models, full and light, 1,665,319 bytes | `7e39fbba322dc9aa88135cf4eb1b27dc2f278997e1ef7a734d2159ae9435535b` |
| `denoise-voice.wasm` | The two voice models, full and light, 4,289,079 bytes | `d032f7cf2c36df685a253772eb4ea50c6a19d0e9b54e27c409a72aa0d9dacd97` |

Each file holds two of upstream's four models (ids from `wasm/denoise_web.c`):

| Id | Model | File | What it is |
|---|---|---|---|
| 0 | CW light | `denoise-cw.wasm` | The first design: one GRU of 64 units, 15 ms hops |
| 3 | CW (full) | `denoise-cw.wasm` | "v2": a band-split RNN, 10 ms hops |
| 1 | Voice light | `denoise-voice.wasm` | The first design, as CW light |
| 2 | Voice (full) | `denoise-voice.wasm` | "v2", as CW full |

The client's Auto setting runs the light model for the mode, which costs next to nothing on any
device. The full models are better denoisers but take a sixth of a core or more (more than a
Raspberry Pi 4 has), so they run only when chosen by name.

Both files are `web/public/` in <https://github.com/e04/HamNoise> at commit `67ba309`
(2 November 2026), unchanged. They are upstream's own builds (`web/scripts/build-wasm.sh`, Emscripten
with WebAssembly SIMD). Each is a standalone module with the network's weights compiled in, and
needs nothing from the page: it imports nothing and exports `denoise_web_*`.

They're committed rather than fetched, so a receiver never has to reach GitHub or a CDN for them,
as with `../audioclass/`. The page fetches one only when HamNoise is chosen as the NR engine, and
only the file for the model that's going to run. `test/hamnoise.test.js` checks both against the hashes above.

## Licence

HamNoise is under the MIT licence, copyright (c) 2026 e04. See `LICENSE` in this directory.
