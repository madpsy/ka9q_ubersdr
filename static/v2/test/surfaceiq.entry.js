// The surface IQ request end to end on the page side: the command, the surface
// registry it answers into, the topic shapes that carry the answer, and the
// pure decision and wording. Bundled together so the command writes into the
// same registry the test reads — separate bundles would each have their own.
export * from '../src/bridge/commands.js';
export {
    getProvidedSurface, normaliseSurface, registerSurface, resetSurfaces, setSurfaceIQ,
    surfaceIQ, unregisterSurface, SURFACE_FIELD_TYPES,
} from '../src/controls/surfaces.js';
export { decideSurfaceIQ, describeIQ, offersOtherWidth, requestLine } from '../src/lib/iqRequest.js';
export { sdrControlSnapshot, sessionSnapshot } from '../src/bridge/snapshots.js';
export { grantWideIQ, wideIQRate } from '../src/radio/constants.js';
export { ERR } from '../src/bridge/protocol.js';
export { createBlockJoiner } from '../src/lib/audioBlocks.js';
