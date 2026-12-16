// One bundle for the E-Coder test: the driver, the surface registry, the
// mapping store, the dispatcher and the function catalogue together — the same
// reason rc28.entry.js gives: bundled apart, each would carry its own copy of
// the surface singletons.

export * from '../src/controls/ecoder.js';
export {
    getSurface, getEcoder, releaseSurfaceExcept, surfaceKeyLabel,
} from '../src/controls/sources.js';
export {
    DEFAULT_STATE, SURFACES, isMappedSurface, loadState,
} from '../src/controls/mappings.js';
export {
    applyTune, watchSurface, setControlContext, setSurfaceMappings, tryAutoConnect, _resetDispatch,
} from '../src/controls/dispatch.js';
export { findFunction } from '../src/controls/functions.js';
