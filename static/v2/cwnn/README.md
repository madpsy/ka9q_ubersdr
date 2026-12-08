# CW neural network

The CW neural network's streaming reader, built to WebAssembly, and the model it runs: CW audio in,
text out, in the listener's browser. It's the same network and the same reader as the server's
`cw-decoder` (the morse extension, `audio_extensions/morse/`), which runs it natively. Served at
`/v2/cwnn/`, and staged into the desktop and mobile apps (`clients/electron/build.sh`,
`clients/capacitor/build.sh`). The CW graph's decoder (`extensions/cw-spots/graph.html`, from
`src/compat/cwGraphDecoder/`) runs it in a worker, `dist/cwnn-worker.js`, which loads `cwnn.mjs`
and the model from here when Start is first pressed, and not before.

| File | What it is | SHA-256 |
|---|---|---|
| `cwnn.wasm` | The reader, 141,962 bytes | `9df001928eeb2359b4fa2dfcb1f4390232776998683f0311143f6a307e27368c` |
| `cwnn.mjs` | Emscripten's loader for it (an ES module; finds `cwnn.wasm` beside itself) | `f2627739be6fd947048d21f78da369d6e8901d349e9783bce7a9f2c3383355d1` |
| `cwnn.d.mts` | Its interface: `Reader` | |
| `cw-nn-wide.onnx` | The wide model, about 3.6 million weights, 15,054,698 bytes | `cd5ee38106348ad86a8f2d40ef1ce7dccea0d7f7fbfd0f2dee0fd1a8a28773ae` |

The model is handed to the reader as bytes (`new Reader(model, rate)`), so it's fetched separately
and only when wanted. It hears any note 400–1200 Hz in the audio, at any speed. The reader reads a
window every two seconds; text more than 1.5 s behind the newest audio is settled (`push()`), and
what follows it is `pending()` and may still change. `sure()` gives a digit a character, 0 (under
10%) to 9 (90% or more); `signal()` the note (Hz) and speed (WPM), 0 until keying is heard.

From madpsy/ubersdr-skimmer at commit `a7ed937` (20 November 2026), unchanged:
`web/src/cwnn/cwnn.{mjs,wasm,d.mts}` (built by its `wasm/build-cw.sh` from `src/cw_nn*.cpp` and
`wasm/src/cw_nn_wasm.cpp`, Emscripten with WebAssembly SIMD) and `data/cw-nn-wide.onnx`. To update,
copy them again from there and change the hashes here and in `test/cwnn.test.mjs`, which checks
them and reads generated CW through them under node.
