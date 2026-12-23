// The Christmas snow on the start overlay. The hook stub must come first — see
// layoutpanel.entry.js.
import { deep, render, reset, walk } from './hookStub.js';
import StartOverlay from '../src/components/StartOverlay.jsx';
import * as snow from '../src/lib/snow.js';

module.exports = { deep, render, reset, walk, StartOverlay, snow };
