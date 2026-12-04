// Entry point for the OTH radar canceller's tests (othr.test.js).
import { OthrProcessor, OTHR_DEFAULTS, describeOthr, radarName, othrSimdSupported } from '../src/lib/othr/processor.js';
import { OTHR_WASM_ABI, OTHR_WASM_SOURCE_SHA256 } from '../src/lib/othr/othr-wasm.generated.js';

export { OthrProcessor, OTHR_DEFAULTS, describeOthr, radarName, othrSimdSupported, OTHR_WASM_ABI, OTHR_WASM_SOURCE_SHA256 };

// The playground's block over the same module.
export { OthrBlock } from '../src/playground/blocks/othr.js';
export { COMPLEX, makeBuffer, sanitizeParams } from '../src/playground/block.js';
export { BLOCK_BY_TYPE } from '../src/playground/blocks/index.js';
