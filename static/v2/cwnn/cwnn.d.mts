// The CW neural network's stream reader built to WebAssembly
// (wasm/build-cw.sh, wasm/src/cw_nn_wasm.cpp).
export interface Reader {
  ok(): boolean;
  error(): string;
  // Samples (-1..1) at the rate given: the text they settled.
  push(samples: Float32Array): string;
  // What follows the settled text as it now reads.
  pending(): string;
  // How sure of each character of the last push()'s text, and of pending():
  // a digit each, "0" (under 10%) to "9" (90% or more).
  sure(): string;
  pendingSure(): string;
  // The last few seconds' note (Hz) and speed (WPM); 0 when not told.
  signal(): { pitch: number; wpm: number };
  finish(): string;
  reset(): void;
  delete(): void;
}
export interface CwNnModule {
  Reader: new (model: Uint8Array, rate: number) => Reader;
}
export default function createCwNn(): Promise<CwNnModule>;
